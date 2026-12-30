import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewEntry, Task } from "@/lib/bindings";
import {
  addDays,
  completedSections,
  dayIn,
  entriesOf,
  filterEntries,
  formatDuration,
  noteLead,
  periodContaining,
  periodLabel,
  planVsActual,
  pullRequestRef,
  remainingEntries,
  reviewLabels,
  shiftPeriod,
  startOfWeek,
  summarize,
  summaryRequest,
  summaryStatusRefresh,
  topicGroups,
  weekStarting,
  yearInReview,
  type ReviewPeriod,
} from "@/lib/review";

afterEach(() => {
  vi.unstubAllEnvs();
});

const hour = 3600;
const reviewNow = new Date(2026, 11, 31).getTime() / 1000;
const day = 24 * hour;
const local = (year: number, month: number, date: number, hours = 0) =>
  new Date(year, month - 1, date, hours).getTime() / 1000;
// The fixtures are built in this machine's time zone, so the summaries are judged in it too.
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function entry(
  id: number,
  outcome: ReviewEntry["outcome"],
  overrides: Partial<Task> = {},
  pullRequest: ReviewEntry["pullRequest"] = null,
): ReviewEntry {
  return {
    pullRequest,
    task: {
      id,
      workspaceId: 1,
      taskType: "feat",
      title: `Task ${id}`,
      description: "",
      status: "in_progress",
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
      milestones: {
        plannedAt: null,
        startedAt: null,
        reviewAt: null,
        completedAt: null,
        reopenedAt: null,
        pausedAt: null,
        lastReviewAt: null,
        activeSeconds: 0,
        pauseCount: 0,
      },
      ...overrides,
    },
    outcome,
    at: local(2026, 10, 13, 15),
    commits: [],
    archived: false,
  };
}

function completed(
  id: number,
  at: number,
  milestones: Partial<Task["milestones"]>,
  overrides: Partial<Task> = {},
  pullRequest: ReviewEntry["pullRequest"] = null,
) {
  const base = entry(id, "completed", { status: "done", ...overrides }, pullRequest);
  base.task.milestones = { ...base.task.milestones, ...milestones, completedAt: at };
  base.at = at;
  return base;
}

function snapshot(number: number): NonNullable<ReviewEntry["pullRequest"]> {
  return {
    number,
    title: `Pull request ${number}`,
    additions: 120,
    deletions: 30,
    changedFiles: 4,
    mergeCommitSha: "abc123",
    reviewCount: 2,
    reviewerCount: 1,
    firstReviewedAt: null,
  };
}

describe("startOfWeek", () => {
  it("finds the Monday of the week, Sunday included", () => {
    expect(startOfWeek(new Date(2026, 9, 12, 0, 0))).toBe("2026-10-12");
    expect(startOfWeek(new Date(2026, 9, 14, 11, 30))).toBe("2026-10-12");
    expect(startOfWeek(new Date(2026, 9, 18, 23, 59))).toBe("2026-10-12");
    expect(startOfWeek(new Date(2026, 10, 1, 9))).toBe("2026-10-26");
  });
});

describe("addDays", () => {
  it("moves across month and year ends", () => {
    expect(addDays("2026-12-28", 7)).toBe("2027-01-04");
    expect(addDays("2026-03-02", -7)).toBe("2026-02-23");
  });
});

describe("periodContaining", () => {
  it("finds the week, month, quarter, and year of a day", () => {
    expect(periodContaining("week", "2026-10-14")).toEqual({ kind: "week", from: "2026-10-12", to: "2026-10-18" });
    expect(periodContaining("month", "2026-02-14")).toEqual({ kind: "month", from: "2026-02-01", to: "2026-02-28" });
    expect(periodContaining("quarter", "2026-12-31")).toEqual({
      kind: "quarter",
      from: "2026-10-01",
      to: "2026-12-31",
    });
    expect(periodContaining("quarter", "2026-01-01")).toEqual({
      kind: "quarter",
      from: "2026-01-01",
      to: "2026-03-31",
    });
    expect(periodContaining("year", "2026-10-14")).toEqual({ kind: "year", from: "2026-01-01", to: "2026-12-31" });
  });
});

describe("shiftPeriod", () => {
  it("moves whole periods across year ends", () => {
    expect(shiftPeriod(weekStarting("2026-12-28"), 1)).toEqual(weekStarting("2027-01-04"));
    expect(shiftPeriod(periodContaining("month", "2026-01-10"), -1)).toEqual({
      kind: "month",
      from: "2025-12-01",
      to: "2025-12-31",
    });
    expect(shiftPeriod(periodContaining("quarter", "2026-11-01"), 1)).toEqual({
      kind: "quarter",
      from: "2027-01-01",
      to: "2027-03-31",
    });
    expect(shiftPeriod(periodContaining("year", "2026-05-01"), -2)).toEqual({
      kind: "year",
      from: "2024-01-01",
      to: "2024-12-31",
    });
  });

  it("moves a custom period by its length in days", () => {
    expect(shiftPeriod({ kind: "custom", from: "2026-12-30", to: "2027-01-02" }, 1)).toEqual({
      kind: "custom",
      from: "2027-01-03",
      to: "2027-01-06",
    });
  });
});

describe("dayIn", () => {
  it("names the day of a time in the given time zone, whatever this machine's is", () => {
    const at = Date.UTC(2026, 2, 31, 20) / 1000;

    expect(dayIn(at, "Asia/Seoul")).toBe("2026-04-01");
    expect(dayIn(at, "UTC")).toBe("2026-03-31");
    expect(dayIn(at, "America/Los_Angeles")).toBe("2026-03-31");
  });
});

describe("periodLabel", () => {
  it("names each kind of period", () => {
    expect(periodLabel(weekStarting("2026-10-12"))).toBe("2026-10-12 to 2026-10-18");
    expect(periodLabel(periodContaining("month", "2026-10-12"))).toBe("2026-10");
    expect(periodLabel(periodContaining("quarter", "2026-10-12"))).toBe("2026 Q4");
    expect(periodLabel(periodContaining("year", "2026-10-12"))).toBe("2026");
  });
});

describe("completedSections", () => {
  const at = local(2026, 5, 1);
  const done = (id: number, overrides: Partial<Task> = {}, completedAt = at) =>
    completed(id, completedAt, {}, overrides);
  const shape = (entries: ReviewEntry[]) =>
    completedSections(entries).map(({ section, tasks, threads }) => ({
      section,
      tasks,
      threads: threads.map(({ entry, followUps }) => [entry.task.id, followUps.map(({ task }) => task.id)]),
    }));

  it("sorts completed tasks into sections by type, a result that was not adopted last whatever its type", () => {
    const types = ["chore", "test", "docs", "refactor", "rnd", "fix", "modify", "feat"] as const;
    const entries = [
      ...types.map((taskType, index) => done(index + 1, { taskType })),
      done(9, { taskType: "feat", resolution: "not_adopted" }),
      entry(10, "started"),
    ];

    expect(shape(entries).map(({ section, threads }) => [section, threads.map(([id]) => id)])).toEqual([
      ["changed", [8, 7]],
      ["fixed", [6]],
      ["learned", [5]],
      ["maintained", [4, 3, 2, 1]],
      ["unchanged", [9]],
    ]);
  });

  it("folds a chain of follow-ups under its first task, in that task's section, each task once", () => {
    const entries = [
      done(3, { title: "Tidy up after #2", taskType: "chore" }),
      done(2, { title: "Repair #1", taskType: "fix" }),
      done(1),
    ];

    expect(shape(entries)).toEqual([{ section: "changed", tasks: 3, threads: [[1, [2, 3]]] }]);
  });

  it("passes over a task that was not adopted, which keeps no follow-ups", () => {
    const entries = [
      done(1),
      done(2, { title: "Try another way for #1", resolution: "not_adopted" }),
      done(3, { title: "Repair #2", taskType: "fix" }),
      done(4, { resolution: "not_adopted" }),
      done(5, { title: "Follow up on #4" }),
    ];

    expect(shape(entries)).toEqual([
      { section: "changed", tasks: 3, threads: [[1, [3]], [5, []]] },
      { section: "unchanged", tasks: 2, threads: [[4, []], [2, []]] },
    ]);
  });

  it("follows the first number in the title that names a completed task with a lower number", () => {
    const entries = [
      done(1),
      done(2),
      done(3, { title: "Move #99 and #4 and #3 next to #2, not #1" }),
      done(4, { title: "Wait for #7" }),
      entry(7, "started"),
    ];

    expect(shape(entries)[0].threads).toEqual([[2, [3]], [4, []], [1, []]]);
  });

  it("orders threads by follow-ups, then latest completion, and follow-ups oldest first", () => {
    const entries = [
      done(1, {}, at),
      done(2, {}, at + 2 * day),
      done(3, {}, at + day),
      done(4, { title: "More for #1" }, at + 4 * day),
      done(5, { title: "Again #1" }, at + 3 * day),
    ];

    expect(shape(entries)[0].threads).toEqual([[1, [5, 4]], [2, []], [3, []]]);
  });
});

describe("remainingEntries", () => {
  it("keeps open work, leaving out completed, done, and archived tasks", () => {
    const entries = [
      entry(1, "started"),
      completed(2, local(2026, 5, 1), {}),
      entry(3, "worked_on", { status: "done" }),
      { ...entry(4, "planned"), archived: true },
      entry(5, "planned", { status: "planned" }),
    ];

    expect(remainingEntries(entries).map(({ task }) => task.id)).toEqual([1, 5]);
  });
});

describe("noteLead", () => {
  const lead = (completionNote: string | null) => noteLead({ id: 12, title: "Add search", completionNote });

  it("takes the first sentence of the first line with text", () => {
    expect(lead("\n  Search works now. It is fast.\nMore.")).toBe("Search works now.");
    expect(lead("Does it work? Yes")).toBe("Does it work?");
    expect(lead("Search works。Next")).toBe("Search works。");
    expect(lead("Shipped in v1.2 now")).toBe("Shipped in v1.2 now");
    expect(lead("1. Index the titles. 2. Rank them")).toBe("1. Index the titles.");
  });

  it("passes over a first line that only names the task and its result", () => {
    expect(lead("Task #12: merged.\nTitles are searchable.")).toBe("Titles are searchable.");
    expect(lead("Add search: done\nTitles are searchable.")).toBe("Titles are searchable.");
    expect(lead("Task #12: merged.")).toBe("Task #12: merged.");
    expect(lead("Task #13: merged.\nTitles are searchable.")).toBe("Task #13: merged.");
  });

  it("is null without a note", () => {
    expect(lead(null)).toBeNull();
    expect(lead(" \n ")).toBeNull();
  });
});

describe("summarize", () => {
  const year = periodContaining("year", "2026-06-01");

  it("counts completed, not adopted, and remaining tasks, commits, and a year's completions by month", () => {
    const dropped = completed(2, local(2026, 3, 5), {}, { resolution: "not_adopted" });
    const worked = entry(4, "worked_on");
    worked.commits = [
      { taskId: 4, sha: "a", message: "A", author: "Ada", committedAt: worked.at },
      { taskId: 4, sha: "b", message: "B", author: "Ada", committedAt: worked.at },
    ];
    const summary = summarize(
      year,
      [completed(1, local(2026, 3, 1), {}), dropped, completed(3, local(2026, 10, 1), {}), worked, entry(5, "started")],
      zone,
    );

    expect(summary.completed).toBe(3);
    expect(summary.notAdopted).toBe(1);
    expect(summary.remaining).toBe(2);
    expect(summary.commits).toBe(2);
    expect(summary.parts?.map(({ completed }) => completed)).toEqual([0, 0, 2, 0, 0, 0, 0, 0, 0, 1, 0, 0]);
    expect(summary.parts?.[2]).toEqual({
      period: periodContaining("month", "2026-03-01"), from: "2026-03-01", to: "2026-03-31", completed: 2,
    });
  });

  it("takes medians over completed tasks that reached both milestones", () => {
    const end = local(2026, 5, 20);
    const summary = summarize(
      year,
      [
        completed(1, end, { plannedAt: end - 10 * day, startedAt: end - 4 * day, reviewAt: end - day }),
        completed(2, end, { plannedAt: end - 2 * day, startedAt: end - 2 * day, reviewAt: end - 3 * hour }),
        completed(3, end, { plannedAt: end - 6 * day }),
        entry(4, "started", {
          milestones: { ...entry(4, "started").task.milestones, plannedAt: end - 100 * day, startedAt: end },
        }),
      ],
      zone,
    );

    expect(summary.leadTime).toEqual({ median: 6 * day, tasks: 3 });
    expect(summary.cycleTime).toEqual({ median: 3 * day, tasks: 2 });
    expect(summary.activeTime).toBeNull();
    expect(summary.reviewTime).toEqual({ median: (day + 3 * hour) / 2, tasks: 2 });
  });

  it("leaves out durations without data and months for a period inside one month", () => {
    const summary = summarize(periodContaining("month", "2026-10-01"), [entry(1, "started")], zone);

    expect(summary.leadTime).toBeNull();
    expect(summary.completed).toBe(0);
  });

  it("counts a month, a quarter, and more than 31 days by week, and shorter periods not at all", () => {
    const entries = [completed(1, local(2026, 11, 30), {}), completed(2, local(2026, 12, 2), {}), completed(3, local(2026, 12, 9), {})];
    const parts = (period: ReviewPeriod) => summarize(period, entries, zone).parts;
    const december = parts(periodContaining("month", "2026-12-05"));
    expect(december).toHaveLength(5);
    // The week in two months counts only the days, and tasks, of this one, and opens whole.
    expect(december?.[0]).toEqual({ period: weekStarting("2026-11-30"), from: "2026-12-01", to: "2026-12-06", completed: 1 });
    expect(december?.[4]).toEqual({ period: weekStarting("2026-12-28"), from: "2026-12-28", to: "2026-12-31", completed: 0 });
    expect(parts(periodContaining("month", "2026-11-30"))?.at(-1)).toMatchObject({ from: "2026-11-30", to: "2026-11-30", completed: 1 });
    expect(parts(periodContaining("quarter", "2026-12-05"))?.find(({ from }) => from === "2026-11-30")?.completed).toBe(2);
    expect(parts(weekStarting("2026-11-30"))).toBeNull();
    expect(parts({ kind: "custom", from: "2026-12-01", to: "2026-12-31" })).toBeNull();
    expect(parts({ kind: "custom", from: "2026-12-01", to: "2027-01-01" })).toHaveLength(5);
  });

  it("leaves pauses out of the active time of completed tasks", () => {
    const end = local(2026, 5, 20);
    const resumed = completed(1, end, { startedAt: end - 10 * day }, {
      timeline: [
        { status: "planned", at: end - 20 * day, reopened: false, reason: null },
        { status: "in_progress", at: end - 10 * day, reopened: false, reason: null },
        { status: "planned", at: end - 9 * day, reopened: false, reason: null },
        { status: "in_progress", at: end - 2 * day, reopened: false, reason: null },
        { status: "in_review", at: end - day, reopened: false, reason: null },
        { status: "done", at: end, reopened: false, reason: null },
      ],
    });

    const summary = summarize(year, [resumed], zone);

    expect(summary.cycleTime).toEqual({ median: 10 * day, tasks: 1 });
    expect(summary.activeTime).toEqual({ median: 3 * day, tasks: 1 });
  });

  it("counts completions per week in the time zone the period was judged in", () => {
    const spring = { kind: "custom" as const, from: "2026-03-01", to: "2026-04-30" };
    const lateOnSunday = completed(1, Date.UTC(2026, 3, 5, 20) / 1000, {});

    const count = (timeZone: string) =>
      summarize(spring, [lateOnSunday], timeZone).parts?.find(({ completed }) => completed > 0)?.from;

    expect(count("UTC")).toBe("2026-03-30");
    expect(count("Asia/Seoul")).toBe("2026-04-06");
  });
});

describe("formatDuration", () => {
  it("shows hours below a day and days above", () => {
    expect(formatDuration(20 * 60)).toBe("<1h");
    expect(formatDuration(5 * hour + 40 * 60)).toBe("6h");
    expect(formatDuration(23.5 * hour)).toBe("1.0d");
    expect(formatDuration(36 * hour)).toBe("1.5d");
  });
});

describe("planVsActual", () => {
  const weekEnd = local(2026, 10, 19);
  const worked = (start: number, end: number): Task["timeline"] => [
    { status: "in_progress", at: start, reopened: false, reason: null },
    { status: "done", at: end, reopened: false, reason: null },
  ];

  it("compares estimates in any unit with active time and rates due dates of completed tasks", () => {
    const entries = [
      completed(1, local(2026, 10, 13, 12), {}, {
        estimate: { unit: "hours", amount: 2 },
        dueDate: "2026-10-13",
        timeline: worked(local(2026, 10, 13, 9), local(2026, 10, 13, 12)),
      }),
      completed(2, local(2026, 10, 15, 10), {}, {
        estimate: { unit: "hours", amount: 4 },
        dueDate: "2026-10-14",
        timeline: worked(local(2026, 10, 15, 9), local(2026, 10, 15, 10)),
      }),
      completed(3, local(2026, 10, 16), {}, {
        estimate: { unit: "days", amount: 0.5 },
        timeline: worked(local(2026, 10, 14, 9), local(2026, 10, 14, 21)),
      }),
      completed(4, local(2026, 10, 16), {}, { estimate: { unit: "hours", amount: 1 } }),
    ];

    const plan = planVsActual(weekEnd, entries, reviewNow);

    expect(plan?.time).toEqual({ tasks: 3, estimated: 18 * hour, actual: 16 * hour });
    expect(plan?.dueDates).toEqual({ tasks: 2, onTime: 1 });
    expect(plan?.late.map(({ task, done, secondsLate }) => [task.id, done, secondsLate])).toEqual([
      [2, true, 10 * hour],
    ]);
  });

  it("counts open tasks late once their due date passed before the end of the period or now", () => {
    const entries = [
      entry(1, "started", { dueDate: "2026-10-14" }),
      entry(2, "started", { dueDate: "2026-10-20" }),
      entry(3, "planned", { dueDate: "2026-10-12", status: "planned" }),
      // Done late, but completed outside this period.
      entry(4, "worked_on", {
        status: "done",
        dueDate: "2026-10-12",
        milestones: { ...entry(4, "worked_on").task.milestones, completedAt: local(2026, 10, 25) },
      }),
    ];

    const late = planVsActual(weekEnd, entries, local(2026, 10, 16, 6))?.late;

    expect(late?.map(({ task, done, secondsLate }) => [task.id, done, secondsLate])).toEqual([
      [3, false, 3 * day + 6 * hour],
      [1, false, day + 6 * hour],
    ]);
    expect(planVsActual(weekEnd, entries, reviewNow)?.late.map(({ task }) => task.id)).toEqual([3, 1]);
    expect(planVsActual(weekEnd, [entry(5, "started")], reviewNow)).toBeNull();
  });

  it("is null when an estimate or an open due date leaves nothing to compare", () => {
    const entries = [
      entry(1, "started", { estimate: { unit: "hours", amount: 2 }, dueDate: "2026-10-20" }),
      completed(2, local(2026, 10, 13), {}, { estimate: { unit: "hours", amount: 1 } }),
    ];

    expect(planVsActual(weekEnd, entries, reviewNow)).toBeNull();
  });
});

describe("yearInReview overruns", () => {
  it("ranks completed tasks by how far their active time overran an hour estimate", () => {
    const overran = (id: number, estimate: number, activeHours: number) =>
      completed(id, local(2026, 5, 1, 12), {}, {
        estimate: { unit: "hours", amount: estimate },
        timeline: [
          { status: "in_progress", at: local(2026, 5, 1, 12) - activeHours * hour, reopened: false, reason: null },
          { status: "done", at: local(2026, 5, 1, 12), reopened: false, reason: null },
        ],
      });
    const entries = [overran(1, 2, 3), overran(2, 1, 6), overran(3, 4, 2), overran(4, 1, 3), overran(5, 2, 4)];

    const year = yearInReview(entries);

    expect(year?.overruns.map(({ task, estimated, actual }) => [task.id, estimated, actual])).toEqual([
      [2, hour, 6 * hour],
      [4, hour, 3 * hour],
      [5, 2 * hour, 4 * hour],
    ]);
  });
});

describe("yearInReview", () => {
  const at = local(2026, 6, 1);
  const sized = (number: number, additions: number, reviewCount: number) => ({
    ...snapshot(number),
    additions,
    deletions: 10,
    changedFiles: 2,
    reviewCount,
  });

  it("sums pull request snapshots and ranks the largest of completed tasks only", () => {
    const entries = [
      completed(1, at, {}, {}, sized(11, 50, 2)),
      completed(2, at, {}, {}, sized(12, 500, 0)),
      completed(3, at, {}, {}, sized(13, 90, 1)),
      completed(4, at, {}, {}, sized(14, 5, 3)),
      entry(5, "opened_for_review", {}, sized(15, 9000, 9)),
    ];

    const year = yearInReview(entries);

    expect(year?.pullRequests).toEqual({
      pullRequests: 4,
      additions: 645,
      deletions: 40,
      changedFiles: 8,
      reviews: 6,
      reviewed: 3,
    });
    expect(year?.largest.map(({ pullRequest }) => pullRequest.number)).toEqual([12, 13, 11]);
    expect(year?.research).toEqual([]);
  });

  it("lists completed research tasks, oldest first, with whether they were adopted", () => {
    const entries = [
      completed(1, local(2026, 9, 1), {}, { taskType: "rnd", resolution: "not_adopted", completionNote: "Too slow" }),
      completed(2, local(2026, 3, 1), {}, { taskType: "rnd", resolution: "merged" }),
      completed(3, at, {}, { resolution: "not_adopted" }),
      entry(4, "started", { taskType: "rnd" }),
    ];

    const year = yearInReview(entries);

    expect(year?.pullRequests).toBeNull();
    expect(year?.research.map(({ task, adopted }) => [task.id, adopted])).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(yearInReview([entry(1, "started"), completed(2, at, {})])).toBeNull();
  });

});

describe("pullRequestRef", () => {
  const bare = "https://github.com/Dubusoft/toodo/pull/636";
  const prefixed = "https://github.com/dubusoft/toodo/pull/636";

  it("takes the first pull request in ref order, as pr:<url> or as a bare GitHub URL", () => {
    expect(pullRequestRef({ refs: ["lane:review", bare] })).toBe(bare);
    expect(pullRequestRef({ refs: [`${bare}/files`] })).toBe(`${bare}/files`);
    expect(pullRequestRef({ refs: [bare, `pr:${prefixed}`] })).toBe(bare);
    expect(pullRequestRef({ refs: [`pr:${prefixed}`, bare] })).toBe(prefixed);
  });

  it("skips refs that are no pull request URL", () => {
    const refs = [
      "pr:636",
      "https://github.com/Dubusoft/toodo/issues/12",
      "https://github.com/Dubusoft/toodo/pull/new",
      "https://example.com/Dubusoft/toodo/pull/636",
    ];
    expect(pullRequestRef({ refs })).toBeNull();
  });
});

describe("filterEntries", () => {
  const entries = [
    entry(1, "completed", { workspaceId: 1, labels: ["search"] }),
    entry(2, "started", { workspaceId: 2, labels: ["q4-goal", "search"] }),
    entry(3, "planned", { workspaceId: 2 }),
  ];
  const ids = (filtered: ReviewEntry[]) => filtered.map(({ task }) => task.id);

  it("keeps the tasks of the chosen workspace and label, every task without a filter", () => {
    expect(ids(filterEntries(entries, { workspaceId: null, label: null }))).toEqual([1, 2, 3]);
    expect(ids(filterEntries(entries, { workspaceId: 2, label: null }))).toEqual([2, 3]);
    expect(ids(filterEntries(entries, { workspaceId: null, label: "search" }))).toEqual([1, 2]);
    expect(ids(filterEntries(entries, { workspaceId: 1, label: "q4-goal" }))).toEqual([]);
  });

  it("offers the labels of the reviewed tasks once each, sorted", () => {
    expect(reviewLabels(entries)).toEqual(["q4-goal", "search"]);
  });
});

describe("summaryRequest", () => {
  it("names the last day only for a custom period and the workspace only when one is chosen", () => {
    expect(summaryRequest(weekStarting("2026-12-21"), null)).toEqual({ period: "week", from: "2026-12-21" });
    expect(summaryRequest({ kind: "custom", from: "2026-12-01", to: "2026-12-10" }, 2)).toEqual({
      period: "custom",
      from: "2026-12-01",
      to: "2026-12-10",
      workspaceId: 2,
    });
  });
});

describe("summaryStatusRefresh", () => {
  const writing = (secondsLeft: number) => ({
    connected: true,
    pending: { requestedAt: 1_800_000_000, state: "writing" as const, secondsLeft },
  });

  it("reads the status every 30 seconds while nothing is being written, or once a request failed", () => {
    expect(summaryStatusRefresh(undefined)).toBe(30_000);
    expect(summaryStatusRefresh({ connected: false, pending: null })).toBe(30_000);
    expect(
      summaryStatusRefresh({ connected: true, pending: { requestedAt: 1_800_000_000, state: "failed", secondsLeft: 0 } }),
    ).toBe(30_000);
    expect(summaryStatusRefresh(writing(600))).toBe(30_000);
  });

  it("reads it a second after a request runs out on the server's clock, when that comes sooner", () => {
    expect(summaryStatusRefresh(writing(12))).toBe(13_000);
    expect(summaryStatusRefresh(writing(0))).toBe(1_000);
  });
});

describe("entriesOf", () => {
  it("finds the tasks in the order named, each once, leaving out those the recap no longer shows", () => {
    const entries = [entry(1, "completed"), entry(2, "started"), entry(3, "completed")];
    expect(entriesOf([3, 9, 1, 3], entries).map(({ task }) => task.id)).toEqual([3, 1]);
    expect(entriesOf([], entries)).toEqual([]);
  });
});

describe("topicGroups", () => {
  it("groups the completed tasks by topic in the order of the entries, skips empty topics, and puts the rest last", () => {
    const entries = [
      entry(1, "completed"),
      entry(2, "completed"),
      entry(3, "started"),
      entry(4, "completed"),
      entry(5, "completed"),
    ];
    const groups = topicGroups(entries, [
      { name: "Sign-in", taskIds: [4, 1] },
      { name: "Planning", taskIds: [3] },
      { name: "Export", taskIds: [2] },
    ]);
    expect(groups.map(({ name, entries }) => [name, entries.map(({ task }) => task.id)])).toEqual([
      ["Sign-in", [1, 4]],
      ["Export", [2]],
      [null, [5]],
    ]);
  });

  it("leaves out the other group when every completed task has a topic", () => {
    const groups = topicGroups([entry(1, "completed"), entry(2, "planned")], [{ name: "Sign-in", taskIds: [1] }]);
    expect(groups.map(({ name }) => name)).toEqual(["Sign-in"]);
  });
});
