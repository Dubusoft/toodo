import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { LAUNCH_ACTION, ledgerRows } from "../src/autopilot.ts";
import { claimDone, closeLane, finishClosedTask, type FlowDeps, watchTick } from "../src/done-flow.ts";
import { eventClass } from "../src/event-policy.ts";
import type { Lane } from "../src/registry.ts";
import { laneNotAdoptedFile, laneReportFile } from "../src/lane-files.ts";
import { openOperations, plan, settleOperation } from "../src/operations.ts";
import { fixedNext, type OwnerPost, renderOwnerPost } from "../src/owner-post.ts";
import { mergeAnchor } from "../src/owner-post-store.ts";
import {
  criterionEvidence, mergePost, needsRealDevice, taskBlocker, type TaskFinish, type TaskFinishedNotice, taskFinishedNotice, type TaskFinishedNoticeDeps,
  taskFinisher, type TaskFinisherDeps,
} from "../src/task-finish.ts";
import { TOODO_DEFAULT_ROOM, type ToodoChat } from "../src/messenger/toodo-chat.ts";
import { ToodoClient, ToodoUnreadable, ToodoWriter } from "../src/toodo-client.ts";
import { depsFor, fakeClock, newWorld, withSqliteStore, withState, type World } from "./fakes.ts";

type Criterion = { id: number; text: string; kind: string; state: string; evidence: string | null };
type Task = { id: number; status: string; resolution: string | null; refs: string[]; notes: { kind: string; body: string }[]; criteria: Criterion[] };

/**
 * A fake toodo `/mcp` endpoint with toodo's result shape; complete_task is refused on a task already done (as toodo's
 * transition rules do) and while a criterion is not met.
 */
const fakeToodo = (task: Task) => {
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

/** One follow-up the finisher handed to deps.append: the lane, the post and the fact it anchors. */
type Appended = { readonly lane: string; readonly post: OwnerPost; readonly anchor: string };

/** A deps.append that records each follow-up and answers message toodo:88, or throws `fails` (the thread refused it). */
const recordingAppend = (fails?: string) => {
  const appended: Appended[] = [];
  const append: TaskFinisherDeps["append"] = async (l, post, anchor) => {
    if (fails) throw new Error(fails);
    appended.push({ lane: l.key, post, anchor });
    return { appended: true, message: "toodo:88" };
  };
  return { appended, append };
};

/** The follow-up the finisher posts for lane `demo` (no Korean title, so its task number) in Korean. */
const followUpPost = (state: OwnerPost["state"], links: readonly string[], next: OwnerPost["next"] = null): OwnerPost =>
  ({ subject: "작업 #951", form: "title", owner: null, state, links, next });

/**
 * Claims `subject` done with its PR bound at the claim, hands the claim to the lead, and settles it five minutes later
 * with the supervisor's finisher (Toodo `task` and its task thread). Returns the settle pass's lines.
 */
const closeMerged = async (
  subject: Lane, task: Task,
  options: { readonly run?: (base: FlowDeps["run"]) => FlowDeps["run"]; readonly appendFails?: string; readonly summary?: TaskFinisherDeps["summary"] } = {},
): Promise<{ lines: string[]; calls: ReturnType<typeof fakeToodo>["calls"]; appended: Appended[] }> => {
  const toodo = fakeToodo(task);
  stops.push(toodo.stop);
  await at(T0).registry.write(subject);
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  await claimDone(at(T0), subject, `merged ${PR}`);
  await at(T0).registry.patch(subject.key, (current) => current.claim ? { claim: { ...current.claim, pulls: [{ repo: "acme/app", number: 1, sha: "a".repeat(40) }] } } : undefined);
  await watchTick(at(T0));
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const { appended, append } = recordingAppend(options.appendFails);
  const finishTask = taskFinisher({ writer, append, language: () => "Korean", ...(options.summary ? { summary: options.summary } : {}) });
  const base = at(T0 + 5 * MIN + 1);
  return { lines: await watchTick({ ...base, ...(options.run ? { run: options.run(base.run) } : {}), finishTask, blockTask: taskBlocker(writer) }), calls: toodo.calls, appended };
};

const MERGED_EVIDENCE = `Merged: ${PR} (read back merged when the lane closed)`;

test("a task-linked lane closing after its merge has its task completed and read back, its merge follow-up posted, and its seen-claim close sent as digest", async () => {
  const task = inProgress([manual(1), manual(2, true)]);
  const { lines, calls, appended } = await closeMerged(lane, task);

  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=done ${PR}`);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(lines[1]).toBe(`TOODO_TASK_COMPLETED demo-lane #951 ${PR} merge=${SHA}; report appended (toodo:88)`);
  expect(eventClass(lines[1] ?? "")).toBe("lead-digest");
  // The pending manual criterion is checked with the merge as evidence; the one already met keeps its own evidence.
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([["met", MERGED_EVIDENCE], ["met", "checked by hand"]]);
  expect(task.status).toBe("done");
  expect(task.refs).toEqual(["pr:https://github.com/acme/app/pull/1"]);
  const post = followUpPost({ stage: "merged", task: "done" }, [PR]);
  const complete = calls.find((c) => c.name === "complete_task");
  expect(complete?.args.refs).toEqual(["pr:https://github.com/acme/app/pull/1"]);
  expect(complete?.args.note).toBe(renderOwnerPost(post, "Korean"));
  // The task shows no commit and no lane key: those stay in the close line and the refs.
  for (const shown of [String(complete?.args.note), MERGED_EVIDENCE]) {
    expect(shown).not.toContain(SHA.slice(0, 7));
    expect(shown).not.toContain("demo-lane");
  }
  expect(appended).toEqual([{ lane: "demo-lane", post, anchor: mergeAnchor([SHA]) }]);
});

test("a merge follow-up and the task's completion note carry the summary lines the lane wrote", async () => {
  const summary = { what: "로그인 오류 문구를 고쳤습니다", how: "문구를 바꾸고 화면에서 확인했습니다", result: "새 문구가 보이는 것을 확인했습니다" };
  const task = inProgress([manual(1)]);
  const { calls, appended } = await closeMerged(lane, task, { summary: (l) => (l.key === lane.key ? summary : undefined) });
  const post = { ...followUpPost({ stage: "merged", task: "done" }, [PR]), summary };
  expect(appended).toEqual([{ lane: "demo-lane", post, anchor: mergeAnchor([SHA]) }]);
  const note = String(calls.find((c) => c.name === "complete_task")?.args.note);
  expect(note).toBe(renderOwnerPost(post, "Korean"));
  expect(note.split("\n").slice(0, 2)).toEqual([
    "작업 #951: 병합했습니다.",
    `${summary.result}. ${summary.what}. ${summary.how}.`,
  ]);
});

test("a merged lane with no Toodo task closes as digest after a seen claim and reports why no follow-up was posted", async () => {
  const { task: _none, ...untasked } = lane;
  const { lines, calls, appended } = await closeMerged(untasked, inProgress([manual(1)]));
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=no-task ${PR}`);
  expect(eventClass(lines[0] ?? "")).toBe("lead-digest");
  expect(lines[1]).toBe(`MERGE_FACT demo-lane ${PR} merge=${SHA}; report not appended: the lane has no Toodo task`);
  expect(eventClass(lines[1] ?? "")).toBe("lead-digest");
  expect(calls).toEqual([]);
  // No task, no thread: nothing is posted.
  expect(appended).toEqual([]);
});

test("the merge follow-up links every merged PR, names no commit, follows the owner's language, and leaves an unconfirmed task to the lead", () => {
  const merges = [
    { repo: "acme/app", number: 1, url: PR, base: "dev", sha: SHA },
    { repo: "acme/web", number: 22, url: "https://github.com/acme/web/pull/22", base: "dev", sha: "fedcba9876" },
  ];
  const deps = (language: string | undefined): TaskFinisherDeps => ({
    writer: new ToodoWriter({ url: "http://127.0.0.1:9", tokenFile: join(state.dir, "mcp-token") }),
    append: async () => ({ appended: false, why: "not used" }),
    language: () => language,
  });
  const links = [PR, "https://github.com/acme/web/pull/22"];
  expect(mergePost(deps("Korean"), lane, merges, "done")).toEqual(followUpPost({ stage: "merged", task: "done" }, links));
  expect(mergePost(deps("Korean"), lane, merges, "open")).toEqual(followUpPost({ stage: "merged", task: "open" }, links));
  expect(mergePost(deps("Korean"), lane, merges, "unknown"))
    .toEqual(followUpPost({ stage: "merged", task: "unknown" }, links, { by: "lead", what: fixedNext("checkTask", "Korean") }));
  // Unset or unknown languages are English: the lane's title, which reads as English, is the subject then.
  for (const language of [undefined, "Klingon"]) {
    expect(mergePost(deps(language), lane, merges.slice(0, 1), "done")).toMatchObject({ subject: "demo", next: null });
    expect(mergePost(deps(language), lane, merges.slice(0, 1), "unknown").next).toEqual({ by: "lead", what: fixedNext("checkTask", language) });
  }
  // The rendered follow-up the thread shows.
  expect(renderOwnerPost(mergePost(deps("Korean"), lane, merges, "done"), "Korean")).toBe([
    "작업 #951: 병합했습니다.",
    `${PR} https://github.com/acme/web/pull/22`,
  ].join("\n"));
  expect(renderOwnerPost(mergePost(deps(undefined), lane, merges.slice(0, 1), "unknown"), undefined)).toBe([
    "demo: Merged. The task's completion could not be read back.",
    "The lead takes it from here. Check the task's completion record.",
    PR,
  ].join("\n"));
});

test("a task toodo refuses to complete wakes the lead with the reason, and the merge is still posted with the task unknown and its check left to the lead", async () => {
  // A URL criterion toodo has not seen met: complete_task is refused.
  const task = inProgress([{ id: 1, text: "deployed", kind: "url", state: "pending", evidence: null }]);
  const { lines, appended } = await closeMerged(lane, task);
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=failed ${PR}`);
  expect(eventClass(lines[0] ?? "")).toBe("lead-urgent");
  expect(lines[1]).toStartWith("TOODO_TASK_NOT_COMPLETED demo-lane #951 toodo: toodo-server refused complete_task: Rejected: criteriaUnmet;");
  expect(eventClass(lines[1] ?? "")).toBe("lead-urgent");
  expect(task.status).toBe("in_progress");
  expect(lines[2]).toBe(`MERGE_FACT demo-lane ${PR} merge=${SHA}; report appended (toodo:88)`);
  expect(eventClass(lines[2] ?? "")).toBe("lead-digest");
  expect(appended).toEqual([{
    lane: "demo-lane", anchor: mergeAnchor([SHA]),
    post: followUpPost({ stage: "merged", task: "unknown" }, [PR], { by: "lead", what: fixedNext("checkTask", "Korean") }),
  }]);
});

test("a merged lane whose task the lead already completed with other refs says toodo=done, warns no one, and still posts the merge with the task done", async () => {
  const task: Task = { ...inProgress([manual(1, true)]), status: "done", resolution: "completed", refs: ["https://github.com/acme/app/pull/2"] };
  const { lines, calls, appended } = await closeMerged(lane, task);
  expect(lines).toEqual([`LANE_CLOSED demo-lane closed seen-claim toodo=done ${PR}`, `MERGE_FACT demo-lane ${PR} merge=${SHA}; report appended (toodo:88)`]);
  expect(calls.map((c) => c.name)).toEqual(["get_task"]);
  expect(task.refs).toEqual(["https://github.com/acme/app/pull/2"]);
  expect(appended).toEqual([{ lane: "demo-lane", post: followUpPost({ stage: "merged", task: "done" }, [PR]), anchor: mergeAnchor([SHA]) }]);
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

test("the task stays completed when its Toodo follow-up cannot be posted, and the lead is told how to post it", async () => {
  const task = inProgress([manual(1)]);
  const { lines, appended } = await closeMerged(lane, task, { appendFails: "chat unavailable" });
  expect(lines[0]).toBe(`LANE_CLOSED demo-lane closed seen-claim toodo=append-failed ${PR}`);
  expect(lines[1]).toBe(`TOODO_TASK_COMPLETED demo-lane #951 ${PR} merge=${SHA}; report not appended: chat unavailable; append it with dori reported demo-lane --text SUBJECT --owner none --next none`);
  expect(task.status).toBe("done");
  expect(appended).toEqual([]);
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
  expect(task.criteria[0]?.evidence).toBe(MERGED_EVIDENCE);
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
  expect(task.notes).toEqual([{ kind: "blocker", body: "This task's autopilot run ended without finishing it: toodo: toodo-server refused complete_task: Rejected: criteriaUnmet. Autopilot does not launch it again; the lead decides whether to fix, drop or retry it." }]);
  expect(attemptData()).toMatchObject({ outcome: "done", toodo: "blocked" });
  // A repeated finish of the same close (a resumed pass) writes nothing and tells no one.
  const before = calls.length;
  const again = await finishClosedTask({ ...at(T0 + 6 * MIN), finishTask: async () => { throw new Error("finished again"); } }, apLane);
  expect(again).toEqual({ tag: "failed", lines: [] });
  expect(calls.length).toBe(before);
});

/** A repo-less autopilot lane `ap-951-1` (Done = its report file) closed and finished by the supervisor. */
const finishRepoless = async (task: Task, attachReport?: TaskFinisherDeps["attachReport"]) => {
  reserveAutopilot();
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  const toodo = fakeToodo(task);
  stops.push(toodo.stop);
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const { appended, append } = recordingAppend();
  const finishTask = taskFinisher({ writer, append, language: () => "Korean", ...(attachReport ? { attachReport } : {}) });
  return { report, calls: toodo.calls, appended, finish: await finishClosedTask({ ...at(T0), finishTask, blockTask: taskBlocker(writer) }, { ...apLane, task: 951, done: `file ${JSON.stringify(report)}` }) };
};

/** The follow-up of a task completed on its report: no PR, the task done. */
const reportPost = followUpPost({ stage: "report", task: "done" }, []);

test("a repo-less autopilot lane without its report leaves the task open with a blocker", async () => {
  const task = inProgress([manual(1)]);
  const { report, finish } = await finishRepoless(task);
  expect(finish?.tag).toBe("unmerged");
  expect(finish?.lines[0]).toContain(`no report of the lane at ${report}`);
  expect(task.status).toBe("in_progress");
  expect(task.notes.map((n) => n.kind)).toEqual(["blocker"]);
});

test("a repo-less autopilot lane is completed with its installed report as evidence and its report follow-up is posted", async () => {
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, "# result\n\n- Criterion 1 holds: checked the lane output, it does.\n- Criterion 2 holds: met before the lane ran.\n");
  const task = inProgress([manual(1), manual(2, true)]);
  const { finish, calls, appended } = await finishRepoless(task);
  expect(finish).toEqual({ tag: "done", lines: [`TOODO_TASK_COMPLETED ap-951-1 #951 report=${report}; report appended (toodo:88)`] });
  expect(task.status).toBe("done");
  // The pending criterion is checked with the report's block citing it; the one already met keeps its own evidence.
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([
    ["met", "- Criterion 1 holds: checked the lane output, it does."], ["met", "checked by hand"],
  ]);
  expect(task.refs).toEqual([]);
  expect(calls.find((c) => c.name === "complete_task")?.args.note).toBe(renderOwnerPost(reportPost, "Korean"));
  expect(appended).toEqual([{ lane: "ap-951-1", post: reportPost, anchor: "report" }]);
  expect(attemptData()).toMatchObject({ toodo: "done" });
});

/** Installs `text` as the repo-less lane's report and finishes the lane. */
const finishOnReport = async (task: Task, text: string, attachReport?: TaskFinisherDeps["attachReport"]) => {
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  rmSync(dirname(report), { recursive: true, force: true });
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, text);
  return finishRepoless(task, attachReport);
};

test("a report citing only some manual criteria checks those, leaves the rest pending and the task in review with a blocker", async () => {
  const task: Task = { ...inProgress([manual(1), manual(2)]), status: "in_review" };
  const { report, finish, calls } = await finishOnReport(task, "# result\n- criterion 1 holds: verified in the output.\n- criterion 3 holds: unrelated.\n");
  expect(finish?.tag).toBe("failed");
  const why = `report ${report} gives no evidence the task can show for manual criteria #2 "criterion 2 holds"; the cited ones were checked; the lead checks the rest with check_criterion and evidence, then completes the task`;
  expect(finish?.lines).toEqual([`TOODO_TASK_NOT_COMPLETED ap-951-1 #951 ${why}; blocker recorded on toodo task #951`]);
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([["met", "- criterion 1 holds: verified in the output."], ["pending", null]]);
  expect(calls.some((c) => c.name === "complete_task")).toBe(false);
  expect(task.status).toBe("in_review");
  // The reason names the report's path, an execution detail: the task's note leaves it to the lead.
  expect(task.notes).toEqual([{ kind: "blocker", body: "This task's autopilot run ended without finishing it: the lead has the details. Autopilot does not launch it again; the lead decides whether to fix, drop or retry it." }]);
  expect(attemptData()).toMatchObject({ toodo: "blocked" });
});

test("a report that only restates a criterion, as a list item or a heading with nothing under it, does not check it", async () => {
  const task = inProgress([manual(1)]);
  const { finish, calls } = await finishOnReport(task, "# Criteria\n- criterion 1 holds\n\n## Criterion 1 holds (manual)\n\n## Notes\n");
  expect(finish?.lines[0]).toStartWith("TOODO_TASK_NOT_COMPLETED ap-951-1 #951 report ");
  expect(task.criteria.map((c) => c.state)).toEqual(["pending"]);
  expect(calls.some((c) => c.name === "check_criterion" || c.name === "complete_task")).toBe(false);
});

/** A report whose only citation names a file path, which the task never shows. */
const LEAKY_REPORT = "# result\n- criterion 1 holds: the run at /srv/out/run.log shows it.\n";

test("a cited block carrying an execution detail is not the evidence: the report attached to the task is", async () => {
  const attachedTo: string[] = [];
  const task = inProgress([manual(1)]);
  const { finish } = await finishOnReport(task, LEAKY_REPORT, async (l) => { attachedTo.push(l.key); return true; });
  expect(finish?.tag).toBe("done");
  expect(attachedTo).toEqual(["ap-951-1"]);
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([["met", "Evidence is in the lane's report (report.md) attached to this task."]]);
});

test("a cited block carrying an execution detail leaves its criterion uncited when the task does not have the report", async () => {
  const task = inProgress([manual(1)]);
  const { finish, calls } = await finishOnReport(task, LEAKY_REPORT, async () => false);
  expect(finish?.tag).toBe("failed");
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
  const { appended, append } = recordingAppend();
  const finishTask = taskFinisher({ writer, append, language: () => "Korean" });
  const lines = await watchTick({ ...at(T0 + 5 * MIN + 1), finishTask, blockTask: taskBlocker(writer) });
  return { announced, lines, calls: toodo.calls, appended, lane: await at(T0).registry.read(subject.key) };
};

test("an autopilot lane that concludes not adopted with no PR closes without an objection and its task is concluded not_adopted", async () => {
  const task = inProgress([manual(1)]);
  const { announced, lines, appended, lane: closed } = await settleNoPr(task, "# Not adopted\nHigh findings: 0.\n");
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
  const post = followUpPost({ stage: "not-adopted", task: "done" }, []);
  // The lane's conclusion, then the outcome as the owner reads it.
  expect(task.notes[0]?.body).toBe(`# Not adopted\nHigh findings: 0.\n\n${renderOwnerPost(post, "Korean")}`);
  expect(closed?.closedAt).toBeDefined();
  expect(closed?.receipt).toMatchObject({ notAdopted: { conclusion } });
  expect(appended).toEqual([{ lane: "ap-951-1", post, anchor: "not-adopted" }]);
  expect(attemptData()).toMatchObject({ outcome: "done", toodo: "not-adopted" });
});

test("an autopilot lane that finished its work with no PR closes on its report and its task is completed, not concluded not_adopted", async () => {
  const task = inProgress([manual(1), manual(2)]);
  const { announced, lines, appended, lane: closed } = await settleNoPr(task, undefined, "# Report\n1. criterion 1 holds: done, see the notes.\n2. **Criterion 2 holds**: done.\n");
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
    ["met", "1. criterion 1 holds: done, see the notes."], ["met", "2. **Criterion 2 holds**: done."],
  ]);
  expect(task.notes.map((n) => n.kind)).toEqual([]);
  expect(closed?.receipt).toMatchObject({ reported: { report } });
  expect(appended).toEqual([{ lane: "ap-951-1", post: reportPost, anchor: "report" }]);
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
  // The reason names the lane, an execution detail kept off the task: the note leaves it to the lead.
  expect(task.notes).toEqual([{ kind: "blocker", body: "This task's autopilot run ended without finishing it: the lead has the details. Autopilot retries it by itself once this task's description, refs or criteria change (up to 3 attempts since the last re-arm); otherwise the owner decides whether to fix, drop or retry it." }]);
  expect(task.status).toBe("planned");
  expect(toodo.calls.filter((c) => c.name === "pause_task").map((c) => c.args)).toEqual([{ id: 951, reason: "autopilot lane ap-951-1 was cancelled" }]);
  expect(attemptData()).toMatchObject({ outcome: "failed", toodo: "blocked" });
  const calls = toodo.calls.length;
  expect((await closeLane({ ...at(T0 + MIN), blockTask }, apLane, "again")).lines).toEqual(["CLOSED ap-951-1 already closed"]);
  expect(toodo.calls.length).toBe(calls);
});

const FOLLOW_UPS = [
  { what: "로그아웃 화면도 같은 방식으로 고칩니다", why: "같은 오류가 날 수 있습니다" },
  { what: "오류 문구를 한곳에서 관리합니다", why: "문구가 여러 곳에 흩어져 있습니다" },
];

/** A finisher over a writer that reads task 951 as `record` and accepts every write, its follow-ups from deps. */
const followUpFinisher = (record: Pick<Task, "status" | "resolution" | "criteria">) => {
  const { appended, append } = recordingAppend();
  const writer: TaskFinisherDeps["writer"] = {
    read: async () => ({ ...inProgress(record.criteria), ...record }) as unknown as Awaited<ReturnType<ToodoWriter["read"]>>,
    checkCriterion: async () => {}, completeTask: async () => {}, concludeNotAdopted: async () => {},
  } as unknown as TaskFinisherDeps["writer"];
  const deps: TaskFinisherDeps = { writer, append, language: () => "Korean", followUps: (l) => (l.key === lane.key ? FOLLOW_UPS : []) };
  return { deps, appended, finish: taskFinisher(deps) };
};

test("a merge follow-up carries the lane's follow-up suggestions and its fact line ends with their count", async () => {
  const { deps, appended, finish } = followUpFinisher({ status: "done", resolution: "completed", criteria: [] });
  expect(mergePost(deps, lane, [], "done").followUps).toEqual(FOLLOW_UPS);
  const merges = [{ repo: "acme/app", number: 1, url: PR, base: "main", sha: SHA }];
  const done = await finish(lane, 951, { merges });
  expect(done.lines).toEqual([`MERGE_FACT demo-lane ${PR} merge=${SHA}; report appended (toodo:88) follow-ups=2`]);
  expect(appended.map((a) => a.post.followUps)).toEqual([FOLLOW_UPS]);
});

test("a report follow-up carries the lane's follow-up suggestions and its completion line ends with their count", async () => {
  const report = join(state.dir, "report-out", "report.md");
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, "- criterion 1 holds: checked on the page\n");
  const { appended, finish } = followUpFinisher({ status: "in_progress", resolution: null, criteria: [manual(1)] });
  const done = await finish(lane, 951, { report });
  expect(done.lines).toEqual([`TOODO_TASK_COMPLETED demo-lane #951 report=${report}; report appended (toodo:88) follow-ups=2`]);
  expect(appended).toEqual([{ lane: "demo-lane", post: { ...followUpPost({ stage: "report", task: "done" }, []), followUps: FOLLOW_UPS }, anchor: "report" }]);
});

test("a merge leaves a real-device criterion unchecked, checks the others, does not complete the task, and tells the lead", async () => {
  const device: Criterion = { ...manual(2), text: "Verified on a real device" };
  const task = inProgress([manual(1), device]);
  const { lines, calls, appended } = await closeMerged(lane, task);
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([["met", MERGED_EVIDENCE], ["pending", null]]);
  expect(task.status).toBe("in_progress");
  expect(calls.map((c) => c.name)).not.toContain("complete_task");
  const notCompleted = lines.find((l) => l.startsWith("TOODO_TASK_NOT_COMPLETED "));
  expect(notCompleted).toStartWith('TOODO_TASK_NOT_COMPLETED demo-lane #951 the merge does not show the real-device criteria #2 "Verified on a real device"; check them with check_criterion and real-device evidence, then complete the task;');
  expect(lines.some((l) => l.startsWith("MERGE_FACT demo-lane "))).toBe(true);
  expect(appended.map((a) => a.post.state)).toEqual([{ stage: "merged", task: "unknown" }]);
});

/** A finishTask that reports the task finished with `tag` and writes nothing. */
const finishedAs = (tag: TaskFinish["tag"], lines: string[] = []): FlowDeps["finishTask"] => async () => ({ tag, lines });

/** An announceTaskFinished that records each notice with the launch attempt's Toodo mark at the time it was posted. */
const recordingNotice = () => {
  const notices: { task: number; outcome: string; mark: unknown }[] = [];
  const announceTaskFinished: TaskFinishedNotice = async (task, outcome) => { notices.push({ task, outcome, mark: attemptData().toodo }); };
  return { notices, announceTaskFinished };
};

test("a task the supervisor finishes is announced once, before its mark is written, and a resumed close announces nothing", async () => {
  reserveAutopilot();
  const { notices, announceTaskFinished } = recordingNotice();
  const finish = await finishClosedTask({ ...at(T0), finishTask: finishedAs("not-adopted"), announceTaskFinished }, apLane);
  expect(finish).toEqual({ tag: "not-adopted", lines: [] });
  expect(notices).toEqual([{ task: 951, outcome: "not-adopted", mark: undefined }]);
  expect(attemptData()).toMatchObject({ toodo: "not-adopted" });
  await finishClosedTask({ ...at(T0 + MIN), finishTask: finishedAs("not-adopted"), announceTaskFinished }, apLane);
  expect(notices).toHaveLength(1);

  // A lane with its own task and no launch attempt is announced as completed too.
  const plain = recordingNotice();
  await finishClosedTask({ ...at(T0), finishTask: finishedAs("append-failed"), announceTaskFinished: plain.announceTaskFinished }, lane);
  expect(plain.notices.map(({ task, outcome }) => [task, outcome])).toEqual([[951, "done"]]);
});

test("a task left unfinished, a lane with no task and a web-manual lane announce nothing", async () => {
  const { notices, announceTaskFinished } = recordingNotice();
  for (const tag of ["failed", "unmerged"] as const) {
    expect((await finishClosedTask({ ...at(T0), finishTask: finishedAs(tag, ["why"]), announceTaskFinished }, lane))?.tag).toBe(tag);
  }
  await finishClosedTask({ ...at(T0), finishTask: finishedAs("no-task"), announceTaskFinished }, plainLane);
  expect(await finishClosedTask({ ...at(T0), finishTask: finishedAs("done"), announceTaskFinished }, { ...lane, webManual: true })).toBeUndefined();
  expect(notices).toEqual([]);
});

test("a notice that cannot be posted is logged and changes neither the finish nor the task's mark", async () => {
  reserveAutopilot();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const finish = await finishClosedTask({
      ...at(T0), finishTask: finishedAs("done", ["TOODO_TASK_COMPLETED ap-951-1 #951"]),
      announceTaskFinished: async () => { throw new Error("chat unavailable"); },
    }, apLane);
    expect(finish).toEqual({ tag: "done", lines: ["TOODO_TASK_COMPLETED ap-951-1 #951"] });
    expect(logged.mock.calls.map((c) => String(c[0]))).toContain("TASK_FINISHED_NOTICE_FAILED ap-951-1 #951 chat unavailable");
  } finally { logged.mockRestore(); }
  expect(attemptData()).toMatchObject({ toodo: "done" });
});

/** A chat that records each post, whose server takes effect keys when `effectKey`. */
const recordingChat = (effectKey: boolean) => {
  const posts: Parameters<ToodoChat["reply"]>[] = [];
  const chat: TaskFinishedNoticeDeps["chat"] = () => ({
    capabilities: async () => ({ effectKey, statusLine: false, takeIds: false }),
    reply: async (...args) => { posts.push(args); return { id: posts.length } as unknown as Awaited<ReturnType<ToodoChat["reply"]>>; },
  });
  return { posts, chat };
};

test("the notice goes to the default room in the app's language with its task key, else in the owner's language", async () => {
  const keyed = recordingChat(true);
  await taskFinishedNotice({
    chat: keyed.chat, language: () => "Korean",
    client: { appLanguage: async () => "en", task: async () => ({ title: "Ship the chat notice" }) as Awaited<ReturnType<ToodoClient["task"]>> },
  })(951, "done");
  expect(keyed.posts).toEqual([[TOODO_DEFAULT_ROOM, "#951 has been finished: Ship the chat notice", [], [], [], false, undefined, "task-finished:951"]]);

  // An unset app language leaves the owner's; an older server's chat gets the post without a key.
  const unkeyed = recordingChat(false);
  await taskFinishedNotice({ chat: unkeyed.chat, language: () => "Korean", client: { appLanguage: async () => null, task: async () => undefined } })(952, "not-adopted");
  expect(unkeyed.posts.map((p) => [p[1], p[7]])).toEqual([["#952 작업은 채택되지 않고 마무리되었습니다", undefined]]);

  // Neither the app language nor the title read back: the owner's language, the number alone.
  const unread = recordingChat(true);
  const fail = async (): Promise<never> => { throw new ToodoUnreadable("toodo-server is down"); };
  await taskFinishedNotice({ chat: unread.chat, language: () => "English", client: { appLanguage: fail, task: fail } })(953, "done");
  expect(unread.posts.map((p) => p[1])).toEqual(["#953 has been finished"]);
});

test("ToodoClient reads the app language with get_app_language and refuses any other answer", async () => {
  const client = (body: string, status = 200) => {
    const urls: string[] = [];
    const reader = new ToodoClient({ url: "http://toodo.test", tokenFile: join(state.dir, "mcp-token") }, {
      fetch: async (url) => { urls.push(url); return new Response(body, { status }); }, sleep: async () => {},
    });
    return { urls, reader };
  };
  const ko = client(`"ko"`);
  expect(await ko.reader.appLanguage()).toBe("ko");
  expect(ko.urls).toEqual(["http://toodo.test/api/rpc/get_app_language"]);
  expect(await client("null").reader.appLanguage()).toBeNull();
  await expect(client(`"fr"`).reader.appLanguage()).rejects.toThrow(`toodo-server get_app_language answered "fr"`);
  await expect(client(`{"code":"unknownCommand"}`, 404).reader.appLanguage()).rejects.toThrow("toodo-server does not know get_app_language");
});

test("needsRealDevice matches criteria asking for a real device or screen and nothing else", () => {
  for (const text of ["실기기에서 알림이 뜨는 것을 확인했다", "실제 기기에서 확인", "실제 폰에서 동작", "실제 단말 확인", "실제 화면에서 확인", "실화면 캡처", "실단말 테스트", "Verified on a real device", "Checked on a physical device", "Looks right on a real screen", "Works On-Device", "tested on device"]) {
    expect([text, needsRealDevice(text)]).toEqual([text, true]);
  }
  for (const text of ["타입체크 통과", "device token is stored", "the screen component renders", "실제 값이 저장된다"]) {
    expect([text, needsRealDevice(text)]).toEqual([text, false]);
  }
});
