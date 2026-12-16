import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type OwnerDecision, updateDecisions } from "../src/decision-store.ts";
import { collectProjectSummary, type ProjectSummary, renderProjectSummary } from "../src/project-summary.ts";
import { STATUS_MAX_CHARS } from "../src/status.ts";
import { ToodoClient, type ToodoFetch, TOODO_PAGE_SIZE } from "../src/toodo-client.ts";

const T0 = Date.parse("2026-12-16T12:00:00.000Z");
const DAY_S = 86_400;
const NOW_S = T0 / 1000;

let dir: string;
let tokenFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dori-project-summary-"));
  tokenFile = join(dir, "web-token");
  writeFileSync(tokenFile, "tok-1\n");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

type Wire = Record<string, unknown> & { id: number; workspaceId: number; status: string };
/** toodo-server's JSON for a task, with the fields toTask reads. */
const wire = (id: number, workspaceId: number, status: string, over: Record<string, unknown> = {}): Wire => ({
  id, workspaceId, title: `Task ${id}`, description: "", status, resolution: status === "done" ? "merged" : null, dependsOn: [], refs: [],
  criteria: [], wait: null, autopilot: false, dueDate: null, milestones: { pausedAt: null, completedAt: null }, notes: [], ...over,
});

/** A toodo-server `/api/rpc` stand-in: list_tasks filters and pages as the server does (highest ids first), get_workspace names. */
const fakeServer = (tasks: readonly Wire[], names: Record<number, string | null> = {}) => {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  const fetch: ToodoFetch = async (url, init) => {
    const command = new URL(url).pathname.replace("/api/rpc/", "");
    const args = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ command, args });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (command === "get_workspace") return Object.hasOwn(names, args.id as number) ? json({ id: args.id, name: names[args.id as number] ?? null }) : json({ error: "workspaceNotFound" }, 404);
    const f = (args.filter ?? {}) as { workspaceId?: number; statuses?: string[]; ids?: number[]; before?: number; limit?: number };
    const hits = tasks.filter((t) => (f.workspaceId === undefined || t.workspaceId === f.workspaceId)
      && (!f.statuses?.length || f.statuses.includes(t.status)) && (f.ids === undefined || f.ids.includes(t.id))
      && (f.before === undefined || t.id < f.before)).sort((a, b) => b.id - a.id);
    return json(f.limit === undefined ? hits : hits.slice(0, f.limit));
  };
  return { calls, client: new ToodoClient({ url: "http://toodo.test", tokenFile }, { fetch }) };
};

const decision = (id: string, patch: Partial<OwnerDecision> = {}): OwnerDecision => ({
  id, state: "open", source: "lead", blocking: false, channel: "decisions", openedAt: T0 - Number(id.slice(1)) * 60_000,
  question: `question ${id}`, options: ["yes", "no"], recommend: 1, reason: "r", waiting: "w", ...patch,
} as OwnerDecision);
const decisions = (...list: OwnerDecision[]) => updateDecisions(dir, () => ({ file: { nextSeq: list.length + 1, decisions: list }, result: undefined }));

test("tasksWhere reads every page: each next page asks below the lowest id read, until a short page", async () => {
  const tasks = Array.from({ length: TOODO_PAGE_SIZE + 1 }, (_, i) => wire(i + 1, 1, "in_progress"));
  const { calls, client } = fakeServer([...tasks, wire(900, 2, "in_progress")]);
  const read = await client.tasksWhere({ workspaceId: 1, statuses: ["in_progress"] });
  expect(read.map((t) => t.id).sort((a, b) => a - b)).toEqual(tasks.map((t) => t.id));
  expect(calls.map((c) => c.args)).toEqual([
    { filter: { workspaceId: 1, statuses: ["in_progress"], limit: TOODO_PAGE_SIZE } },
    { filter: { workspaceId: 1, statuses: ["in_progress"], limit: TOODO_PAGE_SIZE, before: 2 } },
  ]);
});

test("a task carries its completion time from milestones, and a workspace its name", async () => {
  const { client } = fakeServer([wire(3, 1, "done", { milestones: { completedAt: 1234 } }), wire(4, 1, "planned")], { 1: "Toodo" });
  expect((await client.tasksByIds([3, 4])).map((t) => [t.id, t.completedAt])).toEqual([[4, undefined], [3, 1234]]);
  expect(await client.workspace(1)).toEqual({ name: "Toodo", repository: null, machine: null });
  // A marked task that cannot be read throws (an unmarked one is skipped and logged).
  const bad = fakeServer([wire(3, 1, "done", { autopilot: true, milestones: { completedAt: "today" } })]).client;
  await expect(bad.tasksByIds([3])).rejects.toThrow("unreadable milestones.completedAt (#3)");
});

test("the summary groups each workspace's work and the open owner decisions, and leaves out what shows no activity", async () => {
  const { calls, client } = fakeServer([
    wire(1, 1, "in_progress"),
    wire(2, 1, "in_review"),
    wire(3, 1, "done", { milestones: { completedAt: NOW_S - 6 * DAY_S } }),
    wire(4, 1, "done", { milestones: { completedAt: NOW_S - 8 * DAY_S } }),
    wire(5, 1, "planned", { dependsOn: [6] }),
    wire(6, 1, "planned"),
    wire(7, 1, "planned", { wait: { until: NOW_S + DAY_S, status: "in_progress" } }),
    wire(8, 1, "planned", { milestones: { pausedAt: NOW_S - DAY_S, completedAt: null } }),
    wire(9, 1, "in_progress", { notes: [{ kind: "progress", body: "went on", at: 1 }, { kind: "blocker", body: "no access", at: 2 }] }),
    wire(10, 1, "planned", { dependsOn: [3, 777] }),
    wire(40, 2, "planned"),
    wire(50, 3, "done", { milestones: { completedAt: NOW_S - 30 * DAY_S } }),
  ], { 1: "Toodo", 2: null });
  decisions(
    decision("d1", { task: 1 }), decision("d2"), decision("d3", { task: 999 }), decision("d4", { task: 40 }),
    decision("d5", { task: 2, state: "answered" }),
  );
  const t = (task: number) => ({ task, title: `Task ${task}` });
  expect(await collectProjectSummary(client, dir, T0, { days: 7 })).toEqual([
    {
      workspaceId: 1, name: "Toodo", inProgress: [t(1)], inReview: [t(2)], done: [t(3)],
      blocked: [{ ...t(5), why: "prerequisite" }, { ...t(7), why: "waiting" }, { ...t(8), why: "paused" }, { ...t(9), why: "blocker" }],
      ownerTodos: [{ decision: "d1", task: 1, question: "question d1" }],
    },
    { workspaceId: 2, name: null, inProgress: [], inReview: [], done: [], blocked: [], ownerTodos: [{ decision: "d4", task: 40, question: "question d4" }] },
    {
      workspaceId: null, name: null, inProgress: [], inReview: [], done: [], blocked: [],
      ownerTodos: [{ decision: "d3", task: 999, question: "question d3" }, { decision: "d2", question: "question d2" }],
    },
  ]);
  // The ids it did not load (the prerequisite #777 and the decision's #999) are read in one call.
  expect(calls.filter((c) => c.command === "list_tasks" && "ids" in (c.args.filter as object)).map((c) => c.args)).toEqual([{ filter: { ids: [777, 999] } }]);
});

test("for one workspace, a prerequisite elsewhere is looked up, and decisions of other workspaces or no task are left out", async () => {
  const { client } = fakeServer([
    wire(11, 1, "planned", { dependsOn: [40] }), wire(12, 1, "planned", { dependsOn: [41] }), wire(13, 1, "planned", { dependsOn: [42] }),
    wire(40, 2, "planned"), wire(41, 2, "done", { resolution: "not_adopted" }), wire(42, 2, "done"),
  ], { 1: "Toodo" });
  decisions(decision("d1", { task: 40 }), decision("d2"), decision("d3", { task: 13 }));
  expect(await collectProjectSummary(client, dir, T0, { days: 7, workspace: 1 })).toEqual([{
    workspaceId: 1, name: "Toodo", inProgress: [], inReview: [], done: [],
    blocked: [{ task: 11, title: "Task 11", why: "prerequisite" }, { task: 12, title: "Task 12", why: "prerequisite" }],
    ownerTodos: [{ decision: "d3", task: 13, question: "question d3" }],
  }]);
});

const empty = { inProgress: [], inReview: [], done: [], blocked: [], ownerTodos: [] };
const summary: ProjectSummary[] = [
  {
    ...empty, workspaceId: 1, name: "Toodo", inProgress: [{ task: 1, title: "로그인 오류 고치기" }], done: [{ task: 3, title: "Fix the login bug" }],
    blocked: [{ task: 9, title: "배포 스크립트 정리", why: "blocker" }], ownerTodos: [{ decision: "d1", task: 1, question: "어느 쪽으로 할까요?" }],
  },
  { ...empty, workspaceId: 2, name: "Quiet" },
  { ...empty, workspaceId: 4, name: null, inReview: [{ task: 20, title: "Docs pass" }] },
  { ...empty, workspaceId: null, name: null, ownerTodos: [{ decision: "d2", question: "Which server?" }] },
];

test("Korean blocks show only sections with entries, and a title not in Korean as the task's name", () => {
  expect(renderProjectSummary(summary, "ko", 7)).toEqual([
    "[Toodo] 현황\n진행 중\n- #1 로그인 오류 고치기\n최근 7일 완료\n- 작업 #3\n막힘\n- #9 배포 스크립트 정리 (차단 보고)\n오너 할 일\n- #1 어느 쪽으로 할까요?",
    "[워크스페이스 #4] 현황\n검토 중\n- 작업 #20",
    "기타\n오너 할 일\n- Which server?",
  ]);
});

test("English blocks name the window and fall back for titles in another language", () => {
  expect(renderProjectSummary(summary, "en", 3)).toEqual([
    "[Toodo] status\nIn progress\n- Task #1\nDone in the last 3 days\n- #3 Fix the login bug\nBlocked\n- Task #9 (blocker reported)\nOwner to-dos\n- #1 어느 쪽으로 할까요?",
    "[Workspace #4] status\nIn review\n- #20 Docs pass",
    "Other\nOwner to-dos\n- Which server?",
  ]);
});

test("a block longer than a status message is cut with a line counting what was left out", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ task: i + 1, title: `Ship part ${i + 1} of the release` }));
  const [block] = renderProjectSummary([{ ...empty, workspaceId: 1, name: "Big", inProgress: many }], "en", 7);
  expect(block!.length).toBeLessThanOrEqual(STATUS_MAX_CHARS);
  const lines = block!.split("\n");
  expect(lines.slice(0, 3)).toEqual(["[Big] status", "In progress", "- #1 Ship part 1 of the release"]);
  expect(lines.at(-1)).toBe(`…and ${202 - (lines.length - 1)} more lines`);
});
