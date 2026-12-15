import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKER } from "../src/lane-file-contract.ts";
import { laneOutputDir } from "../src/lane-files.ts";
import type { ToodoTask } from "../src/autopilot.ts";
import { laneOutputFiles, laneTaskFiles, pullRequestRef, recordLaneMilestone, recordLaneTransition, resumeWaitingLaneTasks } from "../src/lane-toodo.ts";
import type { Lane } from "../src/registry.ts";
import { type ToodoTaskMoves, ToodoWriteFailed } from "../src/toodo-client.ts";
import { fakeLaneTaskWriter, testTunables } from "./fakes.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const taskLane: Lane = { key: "ap-12-1", title: "t", thread: "toodo:task/12", brief: "/b.md", done: "merged acme/app#7", openedAt: "2026-01-01T00:00:00.000Z", task: 12 };

test("pullRequestRef lowercases the repository", () => {
  expect(pullRequestRef("Dubusoft/Toodo", 636)).toBe("pr:https://github.com/dubusoft/toodo/pull/636");
});

test("each lane transition is one status write on the lane's task, and a lane with no task writes nothing", async () => {
  const { writer, calls } = fakeLaneTaskWriter();
  const deps = { tunables: testTunables(), laneTaskWriter: writer };
  await recordLaneTransition(deps, taskLane, { kind: "done-claimed", pulls: [{ repo: "acme/app", number: 7, sha: "a".repeat(40) }, { repo: "acme/lib", number: 3, sha: "b".repeat(40) }] });
  await recordLaneTransition(deps, taskLane, { kind: "not-done", reasons: ["tests red", "no changelog"] });
  await recordLaneTransition(deps, taskLane, { kind: "paused", note: "owner said wait" });
  await recordLaneTransition(deps, taskLane, { kind: "resumed" });
  expect(calls).toEqual([
    ["review", 12, ["pr:https://github.com/acme/app/pull/7", "pr:https://github.com/acme/lib/pull/3", "lane:ap-12-1"]],
    ["backToInProgress", 12, "Lane ap-12-1 not done: tests red; no changelog"],
    ["pause", 12, "owner said wait"],
    ["resume", 12, "Lane ap-12-1 resumed"],
  ]);

  const { task: _, ...noTask } = taskLane;
  await recordLaneTransition(deps, noTask, { kind: "paused", note: "wait" });
  expect(calls).toHaveLength(4);
});

test("a Toodo failure is one TOODO_TASK_STATUS_FAILED line, never thrown", async () => {
  const { writer, calls } = fakeLaneTaskWriter(new ToodoWriteFailed("task 12 is planned", "invalidStatusChange"));
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await recordLaneTransition({ tunables: testTunables(), laneTaskWriter: writer }, taskLane, { kind: "done-claimed", pulls: [] });
    expect(calls).toEqual([["review", 12, ["lane:ap-12-1"]]]);
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^TOODO_TASK_STATUS_FAILED ap-12-1 done-claimed: .*task 12 is planned/)]);
  } finally {
    logged.mockRestore();
  }
});

test("a milestone is one progress note on the lane's task, and a lane with no task or an empty text writes nothing", async () => {
  const { writer, calls } = fakeLaneTaskWriter();
  const deps = { tunables: testTunables(), laneTaskWriter: writer };
  await recordLaneMilestone(deps, taskLane, "Parser landed");
  expect(calls).toEqual([["addProgressNote", 12, "Parser landed", "progress"]]);
  const { task: _, ...noTask } = taskLane;
  await recordLaneMilestone(deps, noTask, "Parser landed");
  await recordLaneMilestone(deps, taskLane, "  ");
  expect(calls).toHaveLength(1);
});

test("an interview summary milestone also records a decision note for each item the rest option closed", async () => {
  const { writer, calls } = fakeLaneTaskWriter();
  const summary = [
    "[인터뷰 결과] plan.md · 항목 3개, 추천과 다른 항목 1개",
    "- D1 Which store?: 2번 redis (d7) · 추천 1번과 다름",
    "- D2 Where: beside or apart?: 1번 beside the db (d8)",
    "- D3 How long?: 2번 a week (d8, 나머지는 추천대로)",
  ].join("\n");
  await recordLaneMilestone({ tunables: testTunables(), laneTaskWriter: writer }, taskLane, summary);
  expect(calls).toEqual([
    ["addProgressNote", 12, summary, "progress"],
    ["addProgressNote", 12, "Owner decision d8 (interview plan.md D3, the remaining items taken as recommended): How long?\n\nChosen: 2. a week", "decision"],
  ]);
});

test("a failing milestone note is one TOODO_TASK_NOTE_FAILED line, never thrown", async () => {
  const { writer } = fakeLaneTaskWriter(new Error("toodo down"));
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await recordLaneMilestone({ tunables: testTunables(), laneTaskWriter: writer }, taskLane, "Parser landed");
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^TOODO_TASK_NOTE_FAILED ap-12-1 milestone: .*toodo down/)]);
  } finally {
    logged.mockRestore();
  }
});

const toodoTask = (id: number, over: Partial<ToodoTask> = {}): ToodoTask => ({
  id, workspaceId: 1, title: `t${id}`, description: "", status: "planned", resolution: null, dependsOn: [], refs: [], criteria: [],
  wait: null, autopilot: false, dueDate: null, pausedAt: null, waitSetAt: null, ...over,
});
const DEPENDENCY_PAUSED: ToodoTaskMoves = {
  task: toodoTask(12, { dependsOn: [11] }), startedAt: 1_700_000_000,
  latest: { status: "planned", reason: "Waiting on #11 Parser (in_review)" },
};

/** resumeWaitingLaneTasks over `lanes` with task 12 read as `moves` and prerequisite #11 as `dep`; returns the resumes and log lines. */
const resumeOver = async (lanes: readonly Lane[], moves: ToodoTaskMoves = DEPENDENCY_PAUSED, dep: ToodoTask = toodoTask(11, { status: "done", resolution: "merged" })) => {
  const { writer, calls } = fakeLaneTaskWriter();
  const logs: string[] = [];
  await resumeWaitingLaneTasks(lanes, {
    taskMoves: async (id) => (id === moves.task.id ? moves : undefined),
    tasksByIds: async (ids) => (ids.includes(dep.id) ? [dep] : []),
  }, writer, (line) => { logs.push(line); });
  return { calls, logs };
};

test("a live lane's task paused by toodo-server for a prerequisite now done is resumed", async () => {
  const { calls, logs } = await resumeOver([taskLane, { ...taskLane, key: "ap-12-2", status: "not-done" }]);
  expect(calls).toEqual([
    ["resume", 12, "Lane ap-12-1 is running and its prerequisites are done; resumed after a dependency pause"],
    ["resume", 12, "Lane ap-12-2 is running and its prerequisites are done; resumed after a dependency pause"],
  ]);
  expect(logs).toEqual(["LANE_TASK_RESUMED ap-12-1 #12", "LANE_TASK_RESUMED ap-12-2 #12"]);
});

test("a dependency-paused task stays paused while a prerequisite is open or not done as merged or completed", async () => {
  for (const dep of [toodoTask(11, { status: "in_review" }), toodoTask(11, { status: "done", resolution: "not_adopted" })]) {
    expect(await resumeOver([taskLane], DEPENDENCY_PAUSED, dep)).toEqual({ calls: [], logs: [] });
  }
  expect(await resumeOver([taskLane], { ...DEPENDENCY_PAUSED, task: toodoTask(12, { dependsOn: [11, 10] }) })).toEqual({ calls: [], logs: [] });
});

test("a task whose latest pause is not toodo-server's dependency pause, or that never started, is never resumed", async () => {
  for (const latest of [{ status: "planned" as const, reason: "Owner said wait" }, { status: "planned" as const, reason: null }, null]) {
    expect(await resumeOver([taskLane], { ...DEPENDENCY_PAUSED, latest })).toEqual({ calls: [], logs: [] });
  }
  expect(await resumeOver([taskLane], { ...DEPENDENCY_PAUSED, startedAt: null })).toEqual({ calls: [], logs: [] });
});

test("a paused, claimed, closed or taskless lane, and a task already in progress, are left alone", async () => {
  const { task: _, ...noTask } = taskLane;
  const idle: Lane[] = [
    { ...taskLane, status: "paused" }, { ...taskLane, status: "done-claimed" }, { ...taskLane, status: "verified-done" },
    { ...taskLane, closedAt: "2026-01-02T00:00:00.000Z" }, noTask,
  ];
  expect(await resumeOver(idle)).toEqual({ calls: [], logs: [] });
  const started = { ...DEPENDENCY_PAUSED, task: toodoTask(12, { status: "in_progress", dependsOn: [11] }), latest: { status: "in_progress" as const, reason: null } };
  expect(await resumeOver([taskLane], started)).toEqual({ calls: [], logs: [] });
});

test("a failing read or resume is one TOODO_TASK_STATUS_FAILED line per lane, never thrown", async () => {
  const { writer } = fakeLaneTaskWriter(new Error("toodo down"));
  const logs: string[] = [];
  const reader = { taskMoves: async () => DEPENDENCY_PAUSED, tasksByIds: async () => [toodoTask(11, { status: "done", resolution: "completed" })] };
  await resumeWaitingLaneTasks([taskLane], reader, writer, (line) => { logs.push(line); });
  await resumeWaitingLaneTasks([{ ...taskLane, key: "ap-12-2" }], { ...reader, taskMoves: async () => { throw new Error("unreadable"); } }, writer, (line) => { logs.push(line); });
  expect(logs).toEqual([
    expect.stringMatching(/^TOODO_TASK_STATUS_FAILED ap-12-1 resume-ready: .*toodo down/),
    expect.stringMatching(/^TOODO_TASK_STATUS_FAILED ap-12-2 resume-ready: .*unreadable/),
  ]);
});

test("a lane's output attaches its images, GIFs and videos to the thread and its report too to the task, never secrets, data or dot files", () => {
  const root = mkdtempSync(join(tmpdir(), "lane-toodo-"));
  dirs.push(root);
  const stateDir = join(root, "state"), out = laneOutputDir(stateDir, "ap-1-1");
  mkdirSync(join(out, "shots"), { recursive: true });
  mkdirSync(join(out, ".cache"), { recursive: true });
  writeFileSync(join(out, MARKER), "{}");
  writeFileSync(join(out, ".DS_Store"), "x");
  writeFileSync(join(out, ".cache", "blob"), "x");
  writeFileSync(join(out, "report.md"), "# report");
  writeFileSync(join(out, "not-adopted.md"), "# not adopted");
  writeFileSync(join(out, "app-password"), "secret");
  writeFileSync(join(out, "data.json"), "{}");
  writeFileSync(join(out, "notes.txt"), "x");
  writeFileSync(join(out, "demo.mp4"), "mp4");
  writeFileSync(join(out, "shots", "a.png"), "png");
  writeFileSync(join(out, "shots", "b.gif"), "gif");
  expect(laneOutputFiles(stateDir, "ap-1-1").map((f) => [f.name, f.contentType])).toEqual([
    ["demo.mp4", "video/mp4"], ["a.png", "image/png"], ["b.gif", "image/gif"],
  ]);
  expect(laneTaskFiles(stateDir, "ap-1-1").map((f) => [f.name, f.contentType])).toEqual([
    ["demo.mp4", "video/mp4"], ["not-adopted.md", "text/markdown"], ["report.md", "text/markdown"], ["a.png", "image/png"],
    ["b.gif", "image/gif"],
  ]);
});
