import { describe, expect, it } from "vitest";
import type { Task } from "@/lib/bindings";
import { emptyTaskFilter, isFilterActive, matchesFilter, toggleStatus, type ShownStatus, type TaskFilter } from "@/lib/task-filter";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 1,
    workspaceId: 1,
    taskType: "feat",
    title: "Add storage",
    description: "",
    status: "planned",
    dependsOn: [],
    estimate: null,
    dueDate: null,
    labels: [],
    refs: [],
    resolution: null,
    completionNote: null,
    notes: [],
    criteria: [],
    wait: null,
    autopilot: false,
    autopilotAt: null,
    resumeRequestedAt: null,
    timeline: [],
    milestones: { plannedAt: null, startedAt: null, reviewAt: null, completedAt: null, reopenedAt: null, pausedAt: null, lastReviewAt: null, activeSeconds: 0, pauseCount: 0 },
    ...overrides,
  };
}

const noTasks = new Map<number, Task>();

describe("matchesFilter", () => {
  it("trusts server hits only for text, while checking local tasks and all other filters", () => {
    const hit = task();
    const hits = new Set([hit.id]);
    const filter = { ...emptyTaskFilter, query: "storage timeline" };
    expect(matchesFilter(hit, filter, noTasks, hits)).toBe(true);
    expect(matchesFilter(task({ id: 2 }), filter, noTasks, hits)).toBe(false);
    expect(matchesFilter(hit, { ...filter, statuses: ["done"] }, noTasks, hits)).toBe(false);
    expect(matchesFilter(hit, { ...filter, type: "fix" }, noTasks, hits)).toBe(false);
    expect(matchesFilter(hit, { ...filter, autopilot: true }, noTasks, hits)).toBe(false);
  });

  it("finds every word of the query in the title or description, ignoring case", () => {
    const storage = task({ title: "Add SQLite storage", description: "Use rusqlite with migrations" });
    expect(matchesFilter(storage, { ...emptyTaskFilter, query: "sqlite" }, noTasks)).toBe(true);
    expect(matchesFilter(storage, { ...emptyTaskFilter, query: "  storage   MIGRATIONS " }, noTasks)).toBe(true);
    expect(matchesFilter(storage, { ...emptyTaskFilter, query: "storage timeline" }, noTasks)).toBe(false);
  });

  it("finds every word of the query in refs, notes, and the completion note", () => {
    const referenced = task({
      refs: ["pr:Dubusoft/toodo#412", "lane:refund-rounding"],
      notes: [{ kind: "decision", body: "Use banker rounding", at: 1 }],
      completionNote: "Shipped with half-even rounding",
    });
    for (const query of ["banker", "412", "refund-rounding", "half-even", "banker 412"]) {
      expect(matchesFilter(referenced, { ...emptyTaskFilter, query }, noTasks)).toBe(true);
    }
    expect(matchesFilter(referenced, { ...emptyTaskFilter, query: "banker nowhere" }, noTasks)).toBe(false);
  });

  it("tells paused and not adopted tasks apart from their stored status", () => {
    const paused = task({ milestones: { ...task().milestones, startedAt: 1 } });
    const notAdopted = task({ status: "done", resolution: "not_adopted" });
    expect(matchesFilter(paused, { ...emptyTaskFilter, statuses: ["paused"] }, noTasks)).toBe(true);
    expect(matchesFilter(paused, { ...emptyTaskFilter, statuses: ["planned"] }, noTasks)).toBe(false);
    expect(matchesFilter(paused, { ...emptyTaskFilter, statuses: ["ready"] }, noTasks)).toBe(false);
    expect(matchesFilter(notAdopted, { ...emptyTaskFilter, statuses: ["done"] }, noTasks)).toBe(false);
    expect(matchesFilter(notAdopted, { ...emptyTaskFilter, statuses: ["not_adopted"] }, noTasks)).toBe(true);
  });

  it("tells planned tasks that can be started now apart from those waiting on a prerequisite", () => {
    const done = task({ id: 1, status: "done", resolution: "merged" });
    const working = task({ id: 2, status: "in_progress" });
    const notAdopted = task({ id: 3, status: "done", resolution: "not_adopted" });
    const byId = new Map([done, working, notAdopted].map((each) => [each.id, each]));
    const ready: TaskFilter = { ...emptyTaskFilter, statuses: ["ready"] };
    const planned: TaskFilter = { ...emptyTaskFilter, statuses: ["planned"] };

    expect(matchesFilter(task({ id: 4 }), ready, byId)).toBe(true);
    expect(matchesFilter(task({ id: 5, dependsOn: [1] }), ready, byId)).toBe(true);
    expect(matchesFilter(task({ id: 5, dependsOn: [1] }), planned, byId)).toBe(false);
    expect(matchesFilter(task({ id: 6, dependsOn: [1, 2] }), ready, byId)).toBe(false);
    expect(matchesFilter(task({ id: 6, dependsOn: [1, 2] }), planned, byId)).toBe(true);
    expect(matchesFilter(task({ id: 7, dependsOn: [3] }), ready, byId)).toBe(true);
    expect(matchesFilter(task({ id: 7, dependsOn: [3] }), planned, byId)).toBe(false);
    expect(matchesFilter(working, ready, byId)).toBe(false);
  });

  it("shows a task paused by a new prerequisite as ready once that prerequisite is done", () => {
    const milestones = { plannedAt: 10, startedAt: 20, reviewAt: null, completedAt: null, reopenedAt: null, pausedAt: 30, lastReviewAt: null, activeSeconds: 10, pauseCount: 1 };
    const pausedTask = (dependsOn: number[]) =>
      task({ id: 9, dependsOn, milestones });
    const doneAt = (id: number, at: number) =>
      task({ id, status: "done", resolution: "merged", milestones: { ...milestones, completedAt: at, reopenedAt: null, pausedAt: null } });
    const byId = new Map([doneAt(1, 5), doneAt(2, 40), task({ id: 3, status: "in_progress" })].map((each) => [each.id, each]));
    const ready: TaskFilter = { ...emptyTaskFilter, statuses: ["ready"] };
    const paused: TaskFilter = { ...emptyTaskFilter, statuses: ["paused"] };

    // Prerequisite #2 was added while the task ran and completed after the pause.
    expect(matchesFilter(pausedTask([1, 2]), ready, byId)).toBe(true);
    expect(matchesFilter(pausedTask([1, 2]), paused, byId)).toBe(false);
    // Still waiting on #3.
    expect(matchesFilter(pausedTask([2, 3]), paused, byId)).toBe(true);
    // Paused by hand: its prerequisites were done before it started.
    expect(matchesFilter(pausedTask([1]), paused, byId)).toBe(true);
    expect(matchesFilter(pausedTask([]), paused, byId)).toBe(true);
  });

  it("shows a task paused by a prerequisite as ready once that dependency is removed", () => {
    const milestones = { plannedAt: 10, startedAt: 20, reviewAt: null, completedAt: null, pausedAt: 30, reopenedAt: null, lastReviewAt: null, activeSeconds: 10, pauseCount: 1 };
    // The server records the prerequisites a pause waits on as a blocker note at the pause.
    const pausedTask = (kind: "blocker" | "progress") =>
      task({ id: 9, milestones, notes: [{ kind, body: "Paused: waiting on #3", at: 30 }] });
    const ready: TaskFilter = { ...emptyTaskFilter, statuses: ["ready"] };
    const paused: TaskFilter = { ...emptyTaskFilter, statuses: ["paused"] };

    expect(matchesFilter(pausedTask("blocker"), ready, noTasks)).toBe(true);
    // Paused by hand through MCP, which records the reason as a progress note.
    expect(matchesFilter(pausedTask("progress"), paused, noTasks)).toBe(true);
    // A server that keeps the state of notes closes that blocker, and says when an agent wrote it.
    const noted = (author: "agent" | "toodo", closedAt: number | null) =>
      task({ id: 9, milestones, notes: [{ kind: "blocker", body: "Waiting on #3", at: 30, author, closedAt }] });
    expect(matchesFilter(noted("toodo", 40), ready, noTasks)).toBe(true);
    expect(matchesFilter(noted("toodo", null), paused, noTasks)).toBe(true);
    expect(matchesFilter(noted("agent", 40), paused, noTasks)).toBe(true);
  });

  it("shows a task that waits until a time as waiting, neither ready nor blocked, until the wait ends", () => {
    const done = task({ id: 1, status: "done", resolution: "merged" });
    const byId = new Map([[done.id, done]]);
    const filter = (status: ShownStatus): TaskFilter => ({ ...emptyTaskFilter, statuses: [status] });
    const wait = { until: 2_000_000_000, status: "planned" as const };
    const paused = { ...task().milestones, startedAt: 20, pausedAt: 30 };

    for (const waiting of [task({ id: 2, dependsOn: [1], wait }), task({ id: 3, milestones: paused, wait: { ...wait, status: "in_progress" } })]) {
      expect(matchesFilter(waiting, filter("waiting"), byId)).toBe(true);
      expect(matchesFilter(waiting, filter("ready"), byId)).toBe(false);
      expect(matchesFilter(waiting, filter("planned"), byId)).toBe(false);
      expect(matchesFilter(waiting, filter("paused"), byId)).toBe(false);
    }
    // The server clears the wait when it ends.
    expect(matchesFilter(task({ id: 2, dependsOn: [1] }), filter("ready"), byId)).toBe(true);
  });

  it("lets tasks of any selected status through", () => {
    const filter: TaskFilter = { ...emptyTaskFilter, statuses: ["in_progress", "done"] };
    expect(matchesFilter(task({ status: "in_progress" }), filter, noTasks)).toBe(true);
    expect(matchesFilter(task({ status: "done", resolution: "merged" }), filter, noTasks)).toBe(true);
    expect(matchesFilter(task({ status: "in_review" }), filter, noTasks)).toBe(false);
  });

  it("narrows to one task type", () => {
    expect(matchesFilter(task({ taskType: "fix" }), { ...emptyTaskFilter, type: "fix" }, noTasks)).toBe(true);
    expect(matchesFilter(task(), { ...emptyTaskFilter, type: "fix" }, noTasks)).toBe(false);
  });

  it("narrows to tasks marked for autopilot", () => {
    const autopilot = { ...emptyTaskFilter, autopilot: true };
    expect(isFilterActive(autopilot)).toBe(true);
    expect(matchesFilter(task({ autopilot: true, autopilotAt: 5 }), autopilot, noTasks)).toBe(true);
    expect(matchesFilter(task(), autopilot, noTasks)).toBe(false);
    expect(matchesFilter(task(), emptyTaskFilter, noTasks)).toBe(true);
  });

  it("counts a blank query as no filter", () => {
    expect(isFilterActive({ ...emptyTaskFilter, query: "   " })).toBe(false);
    expect(isFilterActive({ ...emptyTaskFilter, type: "docs" })).toBe(true);
    expect(isFilterActive({ ...emptyTaskFilter, statuses: ["done"] })).toBe(true);
  });
});

describe("toggleStatus", () => {
  it("adds a status in the order statuses are shown, and removes one already selected", () => {
    expect(toggleStatus(["done"], "in_progress")).toEqual(["in_progress", "done"]);
    expect(toggleStatus(["in_progress", "done"], "done")).toEqual(["in_progress"]);
  });
});
