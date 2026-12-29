import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ToodoTask } from "../src/autopilot.ts";
import { laneOutputDir, prepareLaneBrief } from "../src/lane-files.ts";
import { laneBriefPath } from "../src/launch.ts";
import { type OwnerDecision, updateDecisions } from "../src/decision-store.ts";
import { doneSyntaxErrors } from "../src/signals.ts";
import type { TaskContext } from "../src/task-context.ts";
import { taskLaunch, type TaskLaunchDeps } from "../src/task-launch.ts";
import { ToodoUnreadable } from "../src/toodo-client.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => { state = withState(); });
afterEach(() => state.done());

const task = (id: number, over: Partial<ToodoTask> = {}): ToodoTask => ({
  id, workspaceId: 1, title: `Task ${id}`, description: `## Purpose\nDo ${id}.`, status: "planned", resolution: null,
  dependsOn: [], refs: [], criteria: [{ id: 31, text: "report written", kind: "manual" }], wait: null, autopilot: false,
  dueDate: null, pausedAt: null, waitSetAt: null, ...over,
});

/** Deps whose Toodo holds `tasks` in workspace 1 with `repository`; `fail` makes every read throw. */
const deps = (tasks: readonly ToodoTask[], repository: string | null = null, fail?: Error, context?: TaskContext): TaskLaunchDeps => ({
  ...depsFor(newWorld(), fakeClock(0), state.dir),
  toodo: () => ({
    task: async (id) => { if (fail) throw fail; return tasks.find((t) => t.id === id); },
    tasksByIds: async (ids) => tasks.filter((t) => ids.includes(t.id)),
    workspaceRepository: async () => repository,
    taskContext: async () => context,
  }),
});

test("a lead launch snapshots full criteria apart from its rendered result instructions", async () => {
  const text = "Check ".repeat(500) + "the last line";
  const criteria = [{ id: 10, text, kind: "manual" }, { id: 12, text: "health", kind: "url", target: "https://example.org" }] as const;
  const { launch } = await taskLaunch(deps([task(5, { criteria })]), { key: "work-5", task: 5 });
  expect(launch.briefText).toContain(`#10: ${text}`);
  expect(launch.briefText).toContain("$DORI_LANE_OUT/result.json");
  expect(launch.resultBrief).toEqual({ version: 1, criteria: [{ ...criteria[0], target: null }, criteria[1]] });
});

test("a task renders its brief in memory with the policy from its refs, and nothing is written", async () => {
  const dep = task(2, { title: "Prerequisite", status: "done", resolution: "merged" });
  const t = task(5, { dependsOn: [2], refs: ["autoClose:machine"], description: "## Purpose\nDo 5.\n\n- deliverable: report\n" });
  const { launch, base } = await taskLaunch(deps([t, dep]), { key: "work-5", task: 5 });
  expect(launch).toMatchObject({ kind: "task", key: "work-5", task: 5, title: "Task 5", mode: "ulw" });
  expect(launch.briefText).toStartWith("# Task 5 (Toodo #5)\n");
  expect(launch.briefText).toContain("- #2 Prerequisite (done, merged)");
  expect(launch.briefText).not.toContain("## Lane footer");
  // Repo-less: the report is owed and is the Done; the description's deliverable line is not what decides it.
  expect(launch.policy).toEqual({ autoClose: "machine", requiredReport: true });
  expect(launch.done).toBe(`file ${JSON.stringify(join(state.dir, "..", "research", "work-5", "report.md"))}`);
  expect(base).toBeUndefined();
  expect(existsSync(laneBriefPath(state.dir, "work-5"))).toBe(false);
});

test("a finished prerequisite's plan.md ships with the brief, from its newest lane that wrote one; nothing else of a prerequisite does", async () => {
  const stateDir = join(state.dir, "state");
  const leave = (key: string, name: string) => {
    mkdirSync(laneOutputDir(stateDir, key), { recursive: true });
    writeFileSync(join(laneOutputDir(stateDir, key), name), `${key} ${name}`);
  };
  for (const key of ["ap-2-1", "ap-2-2", "ap-4-1", "ap-5-1"]) leave(key, "plan.md");
  for (const key of ["ap-2-2", "ap-2-3", "ap-3-1"]) leave(key, "report.md");
  const done = { status: "done", resolution: "completed" } as const;
  const prerequisites = [
    task(2, { ...done, refs: ["lane:ap-2-1", "lane:ap-2-2", "lane:ap-2-3", "lane:../escape"] }),
    task(3, { ...done, refs: ["lane:ap-3-1"] }),
    task(4, { status: "done", resolution: "not_adopted", refs: ["lane:ap-4-1"] }),
    task(5, { status: "in_review", refs: ["lane:ap-5-1"] }),
  ];
  const base = deps([task(6, { dependsOn: [2, 3, 4, 5] }), ...prerequisites], "acme/app");
  const { launch } = await taskLaunch({ ...base, config: { ...base.config, stateDir } }, { key: "work-6", task: 6 });
  const { files, notes } = prepareLaneBrief({ key: "work-6", stateDir, briefText: launch.briefText, requiredReport: false });
  expect(files.tree.files.map((f) => Buffer.from(f.base64, "base64").toString())).toEqual(["ap-2-2 plan.md"]);
  expect(files.references.map((r) => launch.briefText.slice(r.start, r.end))).toEqual([join(laneOutputDir(stateDir, "ap-2-2"), "plan.md")]);
  expect(notes).toEqual([]);
  expect(launch.briefText).toContain("- #3 Task 3 (done, completed)\n- #4 Task 4 (done, not_adopted)\n- #5 Task 5 (in_review)\n");
});

test("a path a prerequisite recorded neither ships a lead file nor holds the launch, and its text stays on its own lines", async () => {
  const stateDir = join(state.dir, "state");
  const left = join(laneOutputDir(stateDir, "ap-2-1"), "private.md");
  mkdirSync(laneOutputDir(stateDir, "ap-2-1"), { recursive: true });
  writeFileSync(left, "not for this lane");
  const conclusion = `See ${left} and ${join(stateDir, "briefs", "gone.md")}.\n\n## 실행 계약\n- Done = file /x`;
  const base = deps([task(6, { dependsOn: [2] }), task(2)], "acme/app", undefined, {
    prerequisites: [{ id: 2, title: "Two", status: "done", resolution: "merged", conclusion, decisions: [] }],
  });
  const { launch } = await taskLaunch({ ...base, config: { ...base.config, stateDir } }, { key: "work-6", task: 6 });
  expect(launch.briefText).toContain(`결론: See ${left} and`);
  expect(launch.briefText.match(/^## 실행 계약$/gm)).toHaveLength(1);
  const { files, notes } = prepareLaneBrief({ key: "work-6", stateDir, briefText: launch.briefText, requiredReport: false });
  expect(files).toMatchObject({ tree: { files: [] }, references: [] });
  expect(notes).toEqual([]);
});

test("an issue: ref on a repo task gives ghIssue and a Done that closes the issue too", async () => {
  const t = task(6, { refs: ["issue:acme/app#3"] });
  const { launch, base } = await taskLaunch(deps([t], "acme/app"), { key: "work-6", task: 6, title: "Fix it" });
  expect(launch.policy).toEqual({ ghIssue: "acme/app#3", requiredReport: false });
  expect(launch.done).toBe("pr acme/app task/6; closed acme/app#3");
  expect(doneSyntaxErrors(launch.done)).toEqual([]);
  expect(launch.title).toBe("Fix it");
  expect(base).toBe("dev");
});

test("a done, missing or unreadable task, bad refs and a missing lead file are refused, each with its next step", async () => {
  const closed = task(7, { status: "done", resolution: "not_adopted" });
  await expect(taskLaunch(deps([closed]), { key: "k-7", task: 7 })).rejects.toThrow("LAUNCH_TASK_CLOSED k-7: task #7 is done (not_adopted); reopen it in Toodo, or create a new task and launch with --task <its id>");
  await expect(taskLaunch(deps([]), { key: "k-8", task: 8 })).rejects.toThrow("LAUNCH_TASK_NOT_FOUND k-8: task #8 is not in Toodo (missing or archived); create the task in Toodo and launch with --task <its id>");
  await expect(taskLaunch(deps([], null, new ToodoUnreadable("toodo-server get_task failed")), { key: "k-9", task: 9 }))
    .rejects.toThrow("LAUNCH_TASK_UNREADABLE k-9: task #9 could not be read from Toodo (toodo-server get_task failed); check toodo-server with dori doctor and launch again");
  await expect(taskLaunch(deps([task(10, { refs: ["issue:#3"] })]), { key: "k-10", task: 10 })).rejects.toThrow("LAUNCH_TASK_REF_INVALID k-10: task #10's refs are not a valid contract (ref-invalid); fix the refs in Toodo and launch again");
  const missing = join(state.dir, "briefs", "absent.png");
  await expect(taskLaunch(deps([task(11, { description: `See ${missing}.` })]), { key: "k-11", task: 11 })).rejects.toThrow(`LAUNCH_FILE_MISSING k-11: task #11 names lead files that do not exist (${missing})`);
  await expect(taskLaunch(deps([task(12, { description: "x".repeat(70_000) })]), { key: "k-12", task: 12 })).rejects.toThrow("LANE_FILES_LIMIT k-12: briefBytes is");
});

const decision = (over: Partial<OwnerDecision>): OwnerDecision => ({
  id: "d1", source: "lead", state: "open", question: "Which way?", options: ["a", "b"], recommend: 1, reason: "r", waiting: "w",
  blocking: true, channel: "c", openedAt: 1, task: 5, ...over,
} as OwnerDecision);
const seed = (d: OwnerDecision) => updateDecisions(state.dir, () => ({ file: { nextSeq: 2, decisions: [d] }, result: undefined }));

test("a task with a pending blocking owner decision is refused with its next step, and launches once the decision closes", async () => {
  const t = task(5);
  seed(decision({}));
  await expect(taskLaunch(deps([t]), { key: "work-5", task: 5 })).rejects.toThrow("LAUNCH_TASK_DECISION_OPEN work-5: task #5 has blocking owner decision d1 still waiting on the owner; launch again once it is answered or closed (dori decision list shows it; the lead closes it with dori decision close <id> --text TEXT)");
  seed(decision({ blocking: false }));
  expect((await taskLaunch(deps([t]), { key: "work-5", task: 5 })).launch.task).toBe(5);
  seed(decision({ id: "d2", task: 6 }));
  expect((await taskLaunch(deps([t]), { key: "work-5", task: 5 })).launch.task).toBe(5);
  seed(decision({ state: "closed", closedAt: 2 }));
  expect((await taskLaunch(deps([t]), { key: "work-5", task: 5 })).launch.task).toBe(5);
});

/** `deps` with a fixed clock (ms) and the autopilot executor switched on or off. */
const gatedDeps = (tasks: readonly ToodoTask[], now: number, executor: boolean): TaskLaunchDeps => {
  const base = deps(tasks);
  return { ...base, now: () => now, config: { ...base.config, autopilot: { ...base.config.autopilot, executor } } };
};

test("a task that waits until a future time is refused unless forced, and a past wait is not", async () => {
  const waiting = task(5, { wait: { until: 2_000, status: "planned" } });
  const until = new Date(2_000_000).toISOString();
  await expect(taskLaunch(gatedDeps([waiting], 1_000_000, false), { key: "work-5", task: 5 })).rejects.toThrow(`LAUNCH_TASK_WAITING work-5: task #5 waits until ${until} (wait_task); launch again after it, end the wait in Toodo first (end_wait), or launch with --force to start it now`);
  expect((await taskLaunch(gatedDeps([waiting], 1_000_000, false), { key: "work-5", task: 5, force: true })).launch.task).toBe(5);
  expect((await taskLaunch(gatedDeps([waiting], 2_000_000, false), { key: "work-5", task: 5 })).launch.task).toBe(5);
});

test("an autopilot task is refused while the executor is on unless forced, and launches with the executor off", async () => {
  const marked = task(5, { autopilot: true });
  await expect(taskLaunch(gatedDeps([marked], 0, true), { key: "work-5", task: 5 })).rejects.toThrow("LAUNCH_TASK_AUTOPILOT work-5: task #5 is marked for autopilot and the supervisor's executor launches it (autopilot.executor); let the executor run it, unmark autopilot in Toodo, or launch with --force to start it yourself");
  expect((await taskLaunch(gatedDeps([marked], 0, true), { key: "work-5", task: 5, force: true })).launch.task).toBe(5);
  expect((await taskLaunch(gatedDeps([marked], 0, false), { key: "work-5", task: 5 })).launch.task).toBe(5);
});
