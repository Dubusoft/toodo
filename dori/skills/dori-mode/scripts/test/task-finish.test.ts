import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { LAUNCH_ACTION, ledgerRows } from "../src/autopilot.ts";
import { claimDone, closeLane, finishClosedTask, watchTick } from "../src/done-flow.ts";
import { eventClass } from "../src/event-policy.ts";
import type { GitHubApi } from "../src/github-types.ts";
import type { Lane } from "../src/registry.ts";
import { laneNotAdoptedFile, laneReportFile, laneOutputDir } from "../src/lane-files.ts";
import { treeDigest } from "../src/lane-file-contract.ts";
import { adoptLane, launchLane } from "../src/launch.ts";
import { openOperations, plan, settleOperation } from "../src/operations.ts";
import { fixedNext, type OwnerPost, renderOwnerPost } from "../src/owner-post.ts";
import { mergeAnchor } from "../src/owner-post-store.ts";
import {
  criterionEvidence, mergePost, needsRealDevice, taskBlocker,
  taskFinisher, type TaskFinisherDeps,
} from "../src/task-finish.ts";
import { ToodoWriter } from "../src/toodo-client.ts";
import { fakeGitHubApi } from "./fake-github.ts";
import { depsFor, fakeClock, fakePull, newWorld, withSqliteStore, withState, type World } from "./fakes.ts";

type Criterion = { id: number; text: string; kind: string; target?: string; state: string; evidence: string | null };
type Task = { id: number; status: string; resolution: string | null; refs: string[]; notes: { kind: string; body: string; decidedBy?: string }[]; criteria: Criterion[] };

/**
 * A fake toodo `/mcp` endpoint with toodo's result shape; complete_task is refused on a task already done (as toodo's
 * transition rules do) and while a criterion is not met. It takes a decision's decided_by and effect_key when `keyed`;
 * `dropped` names tools whose next answer is lost after the write.
 */
const fakeToodo = (task: Task, beforeRead?: (n: number) => void, keyed = false, dropped: string[] = []) => {
  const keys = new Set<unknown>();
  let reads = 0;
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const ok = (id: unknown, value: unknown) => Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
  const refuse = (id: unknown, code: string) => Response.json({
    jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Rejected: ${code}` }], isError: true, structuredContent: { error: { code } } },
  });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const rpc = await req.json() as { id: unknown; method: string; params: { name: string; arguments: Record<string, unknown> } };
      if (rpc.method === "tools/list") {
        const properties = keyed ? { note: {}, decided_by: {}, effect_key: {} } : { note: {} };
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "add_progress_note", inputSchema: { properties } }] } });
      }
      const { name, arguments: a } = rpc.params;
      calls.push({ name, args: a });
      if (req.headers.get("authorization") !== "Bearer mcp-1") return new Response("unknown token", { status: 401 });
      if (name === "get_task") {
        beforeRead?.(++reads);
        return ok(rpc.id, task);
      }
      if (name === "add_progress_note") {
        if (a.effect_key === undefined || !keys.has(a.effect_key)) {
          task.notes.push({ kind: String(a.kind), body: String(a.note), ...(a.decided_by === undefined ? {} : { decidedBy: String(a.decided_by) }) });
        }
        if (a.effect_key !== undefined) keys.add(a.effect_key);
        if (dropped[0] === name) { dropped.shift(); return new Response("lost", { status: 502 }); }
        return ok(rpc.id, task);
      }
      if (name === "check_criterion") {
        const c = task.criteria.find((x) => x.id === a.criterion_id);
        if (!c) return refuse(rpc.id, "criterionNotFound");
        c.state = "met"; c.evidence = String(a.evidence);
        return ok(rpc.id, task);
      }
      if (name === "complete_task") {
        if (task.status === "done") return refuse(rpc.id, "invalidTransition");
        for (const c of task.criteria) {
          if (c.kind === "url" && c.target === "https://example.org/ready") c.state = "met";
        }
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
  // Reports live beside the state directory. Give each test its own parent so a prior report cannot finish a task.
  const root = withState();
  state = { dir: join(root.dir, "state"), done: root.done };
  mkdirSync(state.dir);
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
  options: {
    readonly github?: (base: GitHubApi) => GitHubApi; readonly appendFails?: string; readonly summary?: TaskFinisherDeps["summary"];
    readonly attachReport?: TaskFinisherDeps["attachReport"];
    readonly beforeRead?: (n: number) => void;
  } = {},
): Promise<{ lines: string[]; calls: ReturnType<typeof fakeToodo>["calls"]; appended: Appended[] }> => {
  const toodo = fakeToodo(task, options.beforeRead);
  stops.push(toodo.stop);
  await at(T0).registry.write(subject);
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  await claimDone(at(T0), subject, `merged ${PR}`);
  await at(T0).registry.patch(subject.key, (current) => current.claim ? { claim: { ...current.claim, pulls: [{ repo: "acme/app", number: 1, sha: "a".repeat(40) }] } } : undefined);
  await watchTick(at(T0));
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const { appended, append } = recordingAppend(options.appendFails);
  const finishTask = taskFinisher({
    writer, append, language: () => "Korean", ...(options.summary ? { summary: options.summary } : {}),
    ...(options.attachReport ? { attachReport: options.attachReport } : {}),
  });
  const base = at(T0 + 5 * MIN + 1);
  return { lines: await watchTick({ ...base, ...(options.github && base.github ? { github: options.github(base.github) } : {}), finishTask, blockTask: taskBlocker(writer) }), calls: toodo.calls, appended };
};

const MERGED_EVIDENCE = `Merged: ${PR} (read back merged when the lane closed)`;

const structured = {
  conclusion: "Retry stops after recovery.", why: "Retries continued after success.", limits: "Desktop only.",
  decisions: [{ what: "Use retry.ts", why: "See https://example.org/test", decidedBy: "agent" }],
  criteria: [{ id: 1, evidence: "retry.ts stopped after success" }, { id: 2, evidence: "https://example.org/test returned OK" }],
};
const completion = [structured.conclusion, structured.why, structured.limits].join("\n\n");

const resultLane = (task: Task, result: object, extra: Record<string, string> = {}): Lane => {
  const run = { id: "00000000-0000-4000-8000-000000000001", requiredReport: false };
  const tree = { directories: [], files: Object.entries({ ...extra, "result.json": JSON.stringify(result) }).map(([path, text]) => ({
    path, bytes: Buffer.byteLength(text), base64: Buffer.from(text).toString("base64"),
    sha256: createHash("sha256").update(text).digest("hex"),
  })).sort((a, b) => a.path.localeCompare(b.path)) };
  world.files = { run, tree, revision: 1, sha256: treeDigest(tree) };
  return { ...lane, fileRun: run, done: Object.keys(extra).length ? "pr acme/app fix" : lane.done,
    resultBrief: { version: 1, criteria: task.criteria.map(({ id, text, kind, target }) => ({ id, text, kind, target: target ?? null })) } };
};

test("a result-backed merge keeps distinct evidence, decisions and refs separate from the post and completion", async () => {
  const task = inProgress([manual(1), manual(2)]);
  const root = laneOutputDir(state.dir, lane.key);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "result.json"), "unrelated lead file");
  const { calls, appended } = await closeMerged(resultLane(task, structured), task);
  expect(task.criteria.map((c) => c.evidence)).toEqual(structured.criteria.map((c) => c.evidence));
  expect(task.notes).toEqual([{ kind: "decision", body: "Use retry.ts\n\nWhy: See https://example.org/test\n\nDecided by: agent" }]);
  expect(calls.find((c) => c.name === "complete_task")?.args).toMatchObject({ note: completion, refs: [`pr:${PR}`] });
  expect(appended.map((a) => a.post)).toEqual([followUpPost({ stage: "merged", task: "done" }, [PR])]);
});

for (const verdict of ["PASS", "FAIL"]) {
  test(`a result-backed report uses JSON only and respects VERDICT: ${verdict}`, async () => {
    const task = inProgress([manual(1), manual(2)]);
    const subject = resultLane(task, structured, { "report.md": `VERDICT: ${verdict}\n- unrelated` });
    const { calls, lines } = await settleNoPr(task, undefined, undefined, subject);
    if (verdict === "PASS") {
      expect(calls.find((c) => c.name === "complete_task")?.args.note).toBe(completion);
      expect(task.criteria.map((c) => c.evidence)).toEqual(structured.criteria.map((c) => c.evidence));
    } else {
      expect(lines.join()).toContain("VERDICT: FAIL");
      expect(calls.filter((c) => c.name !== "get_task")).toEqual([]);
    }
  });
}

test("unverified IDs override report citations and retries never duplicate checks or decisions", async () => {
  const task = inProgress([manual(1), manual(2)]);
  const subject = resultLane(task, { ...structured, criteria: [structured.criteria[0], { id: 2, unverified: "No phone" }] },
    { "report.md": "- criterion 2 holds: passed" });
  const { lines, calls, lane: closed, finishing } = await settleNoPr(task, undefined, undefined, subject);
  expect(lines.join()).toContain("#2 unverified");
  expect((await finishClosedTask(finishing(T0), closed!))?.lines.join()).toContain("#2 unverified");
  expect(calls.filter((c) => c.name !== "get_task").map((c) => c.name)).toEqual(["add_progress_note", "check_criterion"]);
  expect(task.status).toBe("in_progress");
  expect(task.criteria[1]).toEqual(manual(2));
});

test("a server with keyed decisions gets who decided apart from the text, once per run and place however often it is sent", async () => {
  const task = inProgress([manual(1), manual(2)]);
  // The same words stand there from an earlier run: this run's decision is a note of its own.
  task.notes.push({ kind: "decision", body: "Use retry.ts\n\nWhy: See https://example.org/test" });
  const decisions = [...structured.decisions, { what: "Keep the limit", why: "Asked for", decidedBy: "owner" }];
  const subject = resultLane(task, { ...structured, decisions, criteria: [structured.criteria[0], { id: 2, unverified: "No phone" }] },
    { "report.md": "# Report" });
  const { calls, lane: closed, finishing } = await settleNoPr(task, undefined, undefined, subject, undefined, { keyed: true, dropped: ["add_progress_note"] });
  await finishClosedTask(finishing(T0), closed!);
  const run = `lane:demo-lane:${subject.fileRun!.id}`;
  expect(calls.filter((c) => c.name === "add_progress_note").map((c) => c.args.effect_key)).toEqual([`${run}:0`, `${run}:0`, `${run}:1`, `${run}:0`, `${run}:1`]);
  expect(task.notes.slice(1)).toEqual([
    { kind: "decision", body: "Use retry.ts\n\nWhy: See https://example.org/test", decidedBy: "agent" },
    { kind: "decision", body: "Keep the limit\n\nWhy: Asked for", decidedBy: "owner" },
  ]);
});

test("a merge leaves changed, removed, new and unverified criteria to the lead", async () => {
  const task = inProgress([manual(1), manual(2), manual(3), manual(4), manual(5),
    { ...manual(6), kind: "url", target: "https://example.org/a" }]);
  const subject = resultLane(task, { ...structured, criteria: [...structured.criteria, { id: 3, evidence: "Three" },
    { id: 4, evidence: "Four" }, { id: 5, unverified: "No phone" }] });
  task.criteria[1]!.text += " now";
  task.criteria[2]!.kind = "url";
  task.criteria[3] = manual(7);
  task.criteria[5]!.target = "https://example.org/b";
  const { lines, calls } = await closeMerged(subject, task);
  for (const reason of ["#2 changed", "#3 changed", "#4 removed", "#5 unverified", "#6 changed", "#7 new"]) {
    expect(lines.join()).toContain(reason);
  }
  expect(calls.filter((c) => c.name === "check_criterion").map((c) => c.args.criterion_id)).toEqual([1]);
  expect(calls.some((c) => c.name === "complete_task")).toBe(false);
});

test("a manual criterion verified by the lead since the claim keeps its evidence and permits completion", async () => {
  const task = inProgress([manual(1)]);
  const subject = resultLane(task, { ...structured, criteria: [{ id: 1, unverified: "No device" }] });
  const { calls } = await closeMerged(subject, task, { beforeRead: (n) => {
    if (n === 1) task.criteria[0] = manual(1, true);
  } });
  expect(task.status).toBe("done");
  expect(task.criteria[0]?.evidence).toBe("checked by hand");
  expect(calls.some((c) => c.name === "check_criterion")).toBe(false);
});

test("URL evidence and unverified findings both leave verification to Toodo at completion", async () => {
  const task = inProgress([1, 2].map((id) => ({ ...manual(id), kind: "url", target: "https://example.org/ready" })));
  const subject = resultLane(task, { ...structured, criteria: [{ id: 1, evidence: "Reachable" }, { id: 2, unverified: "Offline" }] });
  const { calls } = await closeMerged(subject, task);
  expect(task.status).toBe("done");
  expect(calls.filter((c) => c.name === "complete_task")).toHaveLength(1);
  expect(calls.some((c) => c.name === "check_criterion")).toBe(false);
  expect(task.criteria.map((c) => c.evidence)).toEqual([null, null]);
});

test("the writer rechecks the brief at its final read before checking and completing", async () => {
  const task = inProgress([manual(1), manual(2)]);
  const subject = resultLane(task, { ...structured, decisions: [] });
  const { calls, lines } = await closeMerged(subject, task, {
    beforeRead: (n) => { if (n === 2) task.criteria[0]!.text += " changed during finish"; },
  });
  expect(calls.filter((c) => c.name === "check_criterion").map((c) => c.args.criterion_id)).toEqual([2]);
  expect(lines.join()).toContain("#1 changed");
  expect(task.status).toBe("in_progress");
});

test("a new criterion at the last completion read prevents even a complete_task attempt", async () => {
  const task = inProgress([]);
  const subject = resultLane(task, { ...structured, decisions: [], criteria: [] });
  const { calls, lines } = await closeMerged(subject, task, {
    beforeRead: (n) => { if (n === 3) task.criteria.push(manual(3)); },
  });
  expect(lines.join()).toContain("#3 new");
  expect(calls.some((c) => c.name === "complete_task")).toBe(false);
});

test("a task relaunched from an old brief gains a file run but not a result requirement", async () => {
  const task = inProgress([manual(1)]);
  const old = { ...lane, brief: join(state.dir, "old.md"), cwd: state.dir, runner: "local" };
  writeFileSync(old.brief, "Check the result.");
  const deps = at(T0);
  await deps.registry.write(old);
  const { lane: relaunched } = await launchLane(deps, {
    kind: "relaunch", key: old.key, task: task.id, title: old.title, done: old.done, brief: old.brief, cwd: old.cwd,
  }, old);
  expect(relaunched.resultBrief).toBeUndefined();
  expect(relaunched.fileRun).toBeDefined();
  const tree = { directories: [], files: [] };
  world.files = { run: relaunched.fileRun!, tree, revision: 1, sha256: treeDigest(tree) };
  await closeMerged({ ...relaunched, pane: lane.pane }, task);
  expect(task.status).toBe("done");
  expect(task.criteria[0]?.evidence).toBe(MERGED_EVIDENCE);
});

test("an adopted task lane admits its claim without files but leaves completion to the lead", async () => {
  const task = inProgress([manual(1)]);
  world.panes = [{ pane_id: "w:p1", workspace_id: "w", agent: "pi", agent_status: "idle" }];
  const adopted = await adoptLane(at(T0), {
    kind: "task", key: lane.key, pane: "w:p1", title: lane.title, task: task.id, done: lane.done,
    policy: { requiredReport: false }, briefText: "Check the result.",
    resultBrief: { version: 1, criteria: [{ id: 1, text: "criterion 1 holds", kind: "manual", target: null }] },
  });
  expect(adopted.fileRun).toBeUndefined();
  const { lines, calls } = await closeMerged(adopted, task);
  expect(lines.join()).toContain("LANE_CLOSED");
  expect(lines.join()).toContain("TOODO_TASK_NOT_COMPLETED");
  expect(lines.join()).toContain("result.json: missing");
  expect(task.status).toBe("in_progress");
  expect(calls.filter((c) => c.name !== "get_task")).toEqual([]);
});

test("a claimed result lost before merge cannot be replaced by the merge itself", async () => {
  const task = inProgress([manual(1), manual(2)]);
  const { lines, calls } = await closeMerged(resultLane(task, structured), task, { github: (api) => {
    rmSync(join(laneOutputDir(state.dir, lane.key), "result.json"), { force: true });
    return api;
  } });
  expect(lines.join()).toContain("TOODO_TASK_NOT_COMPLETED");
  expect(lines.join()).toContain("result.json");
  expect(calls.filter((c) => c.name !== "get_task")).toEqual([]);
});

test("not adopted keeps optional reasons and limits without checking criteria", async () => {
  const task = inProgress([manual(1), manual(2)]);
  const subject = resultLane(task, structured, { "not-adopted.md": "# Other text" });
  const { calls } = await settleNoPr(task, undefined, undefined, subject);
  expect(task.resolution).toBe("not_adopted");
  expect(calls.find((c) => c.name === "conclude_task")?.args.note).toBe(completion);
  expect(task.criteria).toEqual([manual(1), manual(2)]);
  expect(task.notes.map((n) => n.kind)).toEqual(["decision", "conclusion"]);
});

test("only a no-PR conclusion closes not adopted and leaves all criteria untouched", async () => {
  const task = inProgress([manual(1)]);
  const subject = resultLane(task, { conclusion: "Already available." }, { "not-adopted.md": "# Other text" });
  const merged = { ...subject, done: lane.done };
  await at(T0).registry.write(merged);
  expect(await claimDone(at(T0), merged, "ready")).toContain("#1: add evidence");
  expect((await at(T0).registry.read(subject.key))?.claim).toBeUndefined();
  world.prList = [fakePull({ headRefName: "fix", headRefOid: "a".repeat(40) })];
  await at(T0).registry.write(subject);
  expect(await claimDone(at(T0), subject, "ready")).toContain("#1: add evidence");
  expect((await at(T0).registry.read(subject.key))?.claim).toBeUndefined();
  const { calls, lane: closed, finishing } = await settleNoPr(task, undefined, undefined, subject);
  await finishClosedTask(finishing(T0), closed!);
  expect(calls.filter((c) => c.name !== "get_task").map((c) => c.name)).toEqual(["conclude_task"]);
  expect(task.notes).toEqual([{ kind: "conclusion", body: "Already available." }]);
  expect(task.criteria).toEqual([manual(1)]);
});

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
  // The Done check and the cleanup read the PR merged while the lane is open; once its pane is closed, the finish read
  // gets the PR back MERGED with no merge commit.
  const github = (base: GitHubApi): GitHubApi => fakeGitHubApi({
    ...base,
    pull: async (repo, number, opts) => {
      const r = await base.pull(repo, number, opts);
      return r.ok && world.ops.some((e) => e.op === "close") ? { ok: true, value: { ...r.value, mergeCommit: null } } : r;
    },
  });
  const { lines, calls } = await closeMerged(lane, inProgress([manual(1)]), { github });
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

test("a merged lane leaves a planned task and its criteria alone without asking the lead to complete it", async () => {
  reserveAutopilot();
  const task = { ...inProgress([manual(1)]), status: "planned" };
  const { lines, calls } = await closeMerged(apLane, task);
  expect(lines[0]).toContain("toodo=failed");
  expect(lines[1]).toStartWith("TOODO_TASK_NOT_COMPLETED ap-951-1 #951 task was moved back to planned after the claim; not completed");
  expect(lines.join("\n")).not.toMatch(/finish it yourself|complete toodo task|complete_task/);
  expect(calls.filter((c) => c.name === "check_criterion" || c.name === "complete_task")).toEqual([]);
  expect(task.status).toBe("planned");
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

test("a report cannot finish a lane that reads not-done after its close snapshot", async () => {
  const report = laneReportFile(state.dir, apLane.key);
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(report, "- Criterion 1 holds: confirmed by inspection.\n");
  const task = inProgress([manual(1)]);
  const { finish, calls } = await finishRepoless(task, async () => {
    await at(T0).registry.write({ ...apLane, status: "not-done" });
    return "document";
  });
  expect(finish?.tag).toBe("failed");
  expect(finish?.lines[0]).toStartWith("TOODO_TASK_NOT_COMPLETED ap-951-1 #951 lane is not done;");
  expect(finish?.lines[0]).not.toContain("finish it yourself");
  expect(calls.filter((c) => c.name === "check_criterion" || c.name === "complete_task")).toEqual([]);
  expect(task.status).toBe("in_progress");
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

test.each([
  ["document", "Evidence is in the lane's report (report.md), a document of this task."],
  ["attachment", "Evidence is in the lane's report (report.md) attached to this task."],
] as const)("a cited block carrying an execution detail is not the evidence: the report the task keeps as its %s is", async (place, evidence) => {
  const attachedTo: string[] = [];
  const task = inProgress([manual(1)]);
  const { finish } = await finishOnReport(task, LEAKY_REPORT, async (l) => { attachedTo.push(l.key); return place; });
  expect(finish?.tag).toBe("done");
  expect(attachedTo).toEqual(["ap-951-1"]);
  expect(task.criteria.map((c) => [c.state, c.evidence])).toEqual([["met", evidence]]);
});

test("a cited block carrying an execution detail leaves its criterion uncited when the task does not have the report", async () => {
  const task = inProgress([manual(1)]);
  const { finish, calls } = await finishOnReport(task, LEAKY_REPORT, async () => undefined);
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
 * and `report.md` its claim installs, and the claim settles with the supervisor's finisher: on the pass that announces
 * it when its Done signals or one of those files confirm it, else five minutes later. `announced` is the claim's announcement, `lines` the
 * settle's lines.
 */
const settleNoPr = async (task: Task, conclusion?: string, report?: string, manual?: Lane, attachReport?: TaskFinisherDeps["attachReport"],
  server: { readonly keyed?: boolean; readonly dropped?: string[] } = {}) => {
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
  const toodo = fakeToodo(task, undefined, server.keyed, server.dropped);
  stops.push(toodo.stop);
  await at(T0).registry.write(subject);
  await claimDone(at(T0), subject, "investigated: nothing to change");
  const writer = new ToodoWriter({ url: toodo.url, tokenFile: join(state.dir, "mcp-token") });
  const { appended, append } = recordingAppend();
  const finishTask = taskFinisher({ writer, append, language: () => "Korean", ...(attachReport ? { attachReport } : {}) });
  const finishing = (time: number) => ({ ...at(time), finishTask, blockTask: taskBlocker(writer) });
  const [claimed, ...settled] = await watchTick(finishing(T0));
  const announced = claimed === undefined ? [] : [claimed];
  const lines = settled.length ? settled : await watchTick(finishing(T0 + 5 * MIN + 1));
  return { announced, lines, calls: toodo.calls, appended, lane: await at(T0).registry.read(subject.key), finishing };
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

test("a not-adopted lane has its outputs attached to its task, and a failed attach still concludes the task", async () => {
  const attachedTo: string[] = [];
  const task = inProgress([manual(1)]);
  await settleNoPr(task, "# Not adopted\nnothing to change\n", undefined, undefined, async (l) => { attachedTo.push(l.key); return undefined; });
  expect(attachedTo).toEqual(["ap-951-1"]);
  expect(task.resolution).toBe("not_adopted");
  const failing = inProgress([manual(1)]);
  await settleNoPr(failing, "# Not adopted\nnothing to change\n", undefined, { ...taskLane, key: "man-951-2" }, async () => { throw new Error("toodo down"); });
  expect(failing.resolution).toBe("not_adopted");
});

test("a repo-less lane whose file Done signal holds is completed on its report on the pass that announces its claim", async () => {
  reserveAutopilot();
  const report = laneReportFile(at(T0).config.stateDir, "ap-951-1");
  const task = inProgress([manual(1)]);
  const subject: Lane = { ...apLane, task: 951, done: `file ${JSON.stringify(report)}` };
  const { announced, lines, lane: closed } = await settleNoPr(task, undefined, "# Report\n1. criterion 1 holds: done.\n", subject);
  expect(announced[0]).toEndWith("| verified: pr=none sig=ok");
  expect(closed?.closedAt).toBe(new Date(T0).toISOString());
  expect(lines[0]).toBe("LANE_CLOSED ap-951-1 closed seen-claim toodo=done");
  expect(task.status).toBe("done");
  expect(task.criteria.map((c) => c.state)).toEqual(["met"]);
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

test("a merged lane has its outputs attached to its task, and a failed attach still completes the task", async () => {
  const attachedTo: string[] = [];
  const task = inProgress([manual(1)]);
  await closeMerged(lane, task, { attachReport: async (l) => { attachedTo.push(l.key); return "document"; } });
  expect(attachedTo).toEqual(["demo-lane"]);
  expect(task.status).toBe("done");
  const failing = inProgress([manual(1)]);
  await closeMerged({ ...lane, key: "demo-lane-2" }, failing, { attachReport: async () => { throw new Error("toodo down"); } });
  expect(failing.status).toBe("done");
});

test("needsRealDevice matches criteria asking for a real device or screen and nothing else", () => {
  for (const text of ["실기기에서 알림이 뜨는 것을 확인했다", "실제 기기에서 확인", "실제 폰에서 동작", "실제 단말 확인", "실제 화면에서 확인", "실화면 캡처", "실단말 테스트", "Verified on a real device", "Checked on a physical device", "Looks right on a real screen", "Works On-Device", "tested on device"]) {
    expect([text, needsRealDevice(text)]).toEqual([text, true]);
  }
  for (const text of ["타입체크 통과", "device token is stored", "the screen component renders", "실제 값이 저장된다"]) {
    expect([text, needsRealDevice(text)]).toEqual([text, false]);
  }
});
