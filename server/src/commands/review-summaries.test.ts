import { expect, test } from "bun:test";
import type { ReviewReportRequest, ReviewSummaryLine } from "../../../src/lib/api.ts";
import type { TaskId, Workspace } from "../domain/model.ts";
import type { Storage } from "../storage/storage.ts";
import { finish, memoryStorage, newTask, workspace } from "../storage/storage-fixtures.ts";
import { commandFailure } from "./command-fixtures.ts";
import { reviewReport, setReviewTimeZone } from "./review.ts";
import { getReviewSummary, saveReviewSummary, type SaveReviewSummaryRequest } from "./review-summaries.ts";

const WEEK = { period: "week", from: "2026-11-02" } as const;

const second = (at: string) => Temporal.Instant.from(at).epochMilliseconds / 1000;

/** A storage whose clock is at noon of a November day, with the workspace `toodo`; day 0 is October 31, day 31
 * December 1. */
function week(): { storage: Storage; toodo: Workspace; on: (day: number) => number; done: (title: string, day: number) => TaskId } {
  const storage = memoryStorage();
  setReviewTimeZone(storage, "UTC");
  const toodo = workspace(storage, "toodo");
  const on = (day: number) => {
    const at = second("2026-11-01T12:00:00Z") + (day - 1) * 86_400;
    storage.setClock(() => at);
    return at;
  };
  const done = (title: string, day: number) => {
    on(day);
    const { id } = storage.createTask(newTask(toodo, title));
    finish(storage, id);
    return id;
  };
  return { storage, toodo, on, done };
}

const line = (text: string, taskIds: number[], nothingLeft = false): ReviewSummaryLine => ({ text, taskIds, nothingLeft });

const summary = (workspaceId: number | null, fields: Partial<SaveReviewSummaryRequest>): SaveReviewSummaryRequest => ({
  ...WEEK, workspaceId, lines: [], topics: [], asOf: null, ...fields,
});

test("a summary is kept once per workspace and period, and read for any day of it", () => {
  const { storage, toodo, on, done } = week();
  const login = done("Add login", 3);
  const at = on(4);
  const saved = saveReviewSummary(storage, summary(toodo.id, {
    lines: [line(" Sign-in works. ", [login, login]), line("Nothing is left.", [], true)],
    topics: [{ name: "Sign-in", taskIds: [login] }],
  }));
  expect(saved).toEqual({
    period: "week", from: "2026-11-02", to: "2026-11-08", workspaceId: toodo.id,
    lines: [line("Sign-in works.", [login]), line("Nothing is left.", [], true)],
    topics: [{ name: "Sign-in", taskIds: [login] }],
    otherTaskIds: [], asOf: at, writtenAt: at, completedSince: 0, reopenedSince: 0,
  });
  const read = (workspaceId: number | null, date: string) => getReviewSummary(storage, { period: "week", date, workspaceId });
  expect(read(toodo.id, "2026-11-08")).toEqual(saved);
  expect(read(toodo.id, "2026-11-09")).toBeNull();
  expect(read(null, "2026-11-04")).toBeNull();

  const all = saveReviewSummary(storage, summary(null, { lines: [line("All of it.", [login])] }));
  const rewritten = saveReviewSummary(storage, summary(toodo.id, { lines: [line("Sign-in shipped.", [login])] }));
  expect(read(toodo.id, "2026-11-04")).toEqual(rewritten);
  expect(read(null, "2026-11-04")).toEqual(all);
});

test("a summary without evidence, or with tasks the period does not have, is refused and the saved one stays", () => {
  const { storage, toodo, on, done } = week();
  const login = done("Add login", 3);
  const later = done("Add search", 10);
  const elsewhere = storage.createTask(newTask(workspace(storage, "site"), "Elsewhere")).id;
  on(11);
  const saved = saveReviewSummary(storage, summary(toodo.id, { lines: [line("Sign-in works.", [login])] }));
  const refused = (fields: Partial<SaveReviewSummaryRequest>) => {
    const error = commandFailure(() => saveReviewSummary(storage, summary(toodo.id, fields)));
    expect(error.kind).toBe("invalidInput");
    expect(getReviewSummary(storage, { ...WEEK, workspaceId: toodo.id })).toEqual(saved);
    return error.message;
  };

  const lines = [line("Sign-in works.", [login])];
  expect(refused({ lines: [...lines, line("Search works.", [])] })).toContain("line 2 names no task it rests on");
  const outside = refused({ lines: [line("Search works.", [login, later, elsewhere, 999])] });
  expect(outside).toContain(`task ${later}, which reached no milestone from 2026-11-02 to 2026-11-08`);
  expect(outside).toContain(`task ${elsewhere}, which is in workspace 2, not 1`);
  expect(outside).toContain("task 999, which does not exist");
  expect(outside).not.toContain(`task ${login},`);
  expect(refused({})).toContain("it has no lines");
  expect(refused({ lines: [line("Nothing is left.", [login], true)] })).toContain("line 1 says that nothing is left but names tasks");
  expect(refused({ lines: [line("Nothing.", [], true), line("None.", [], true)] })).toContain("more than one line");
  expect(refused({ lines, topics: [{ name: "Search", taskIds: [later] }] })).toContain('topic "Search" names task');
  expect(refused({ lines, topics: [{ name: "Search", taskIds: [] }] })).toContain('topic "Search" names no task');
  expect(refused({ lines, topics: [{ name: "A", taskIds: [login] }, { name: "B", taskIds: [login] }] })).toContain("keep it in one");
  expect(refused({ lines, asOf: storage.now() + 1 })).toContain("is after now");
});

test("completed tasks outside the topics are listed, and those completed or reopened since are counted", () => {
  const { storage, toodo, on, done } = week();
  const [login, search, docs] = [done("Add login", 2), done("Add search", 3), done("Write docs", 3)];
  const open = storage.createTask(newTask(toodo, "Still open")).id;
  const read = () => getReviewSummary(storage, { ...WEEK, workspaceId: toodo.id })!;
  const asOf = on(4);
  // Completed after the records were read and before the summary was saved.
  const between = done("Add filters", 5);
  on(6);
  const saved = saveReviewSummary(storage, summary(toodo.id, {
    lines: [line("Sign-in works.", [login]), line("One is left.", [open])],
    topics: [{ name: "Sign-in", taskIds: [login] }],
    asOf,
  }));
  expect(saved).toMatchObject({ otherTaskIds: [search, docs, between], asOf, writtenAt: storage.now(), completedSince: 1, reopenedSince: 0 });

  on(7);
  storage.reopenTask(search, "Misses titles", "Reopened");
  storage.reopenTask(docs, "Outdated", "Reopened");
  expect(read()).toMatchObject({ otherTaskIds: [between], completedSince: 1, reopenedSince: 2 });
  finish(storage, search);
  expect(read()).toMatchObject({ otherTaskIds: [between, search], completedSince: 2, reopenedSince: 1 });
  // Completed after the period: the period no longer has it, and no task of the next one counts.
  on(10);
  finish(storage, docs);
  done("Next week", 10);
  expect(read()).toMatchObject({ otherTaskIds: [between, search], completedSince: 2, reopenedSince: 1 });
});

test("the Markdown report starts with the summary of its period and is otherwise as without one", () => {
  const { storage, toodo, on, done } = week();
  const [login, search] = [done("Add login", 3), done("Add search", 4)];
  on(5);
  const report = (fields: Partial<ReviewReportRequest> = {}) =>
    reviewReport(storage, { ...WEEK, workspaceId: toodo.id, format: "markdown", ...fields }).contents;
  const others: Partial<ReviewReportRequest>[] = [
    { format: "csv" }, { workspaceId: null }, { label: "docs" }, { timeZone: "Asia/Seoul" }, { period: "month" },
  ];
  const [plain, plainOthers] = [report(), others.map(report)];
  saveReviewSummary(storage, summary(toodo.id, {
    lines: [line("**New:** Sign-in\nworks.", [login]), line("Search works.", [search])],
    topics: [{ name: "Sign-in", taskIds: [login] }],
  }));

  const title = "# Week review: 2026-11-02 to 2026-11-08\n\n";
  const written = "## Summary\n\n- **New:** Sign-in works.\n- Search works.\n\nWritten from the records of 2026-11-05 12:00";
  expect(report()).toBe(plain.replace(`${title}## Summary\n`, `${title}${written}.\n\n## Counts\n`));
  expect(others.map(report)).toEqual(plainOthers);

  done("Add filters", 6);
  storage.reopenTask(search, "Misses titles", "Reopened");
  expect(report()).toStartWith(`${title}${written}, 1 more finished since, 1 reopened since.\n\n## Counts\n`);
});

test("the brief report gives each task's ID, title, and first sentence of its note", () => {
  const { storage, toodo, on } = week();
  const at = on(3);
  const add = (title: string, note?: string) => {
    const { id } = storage.createTask(newTask(toodo, title));
    if (note !== undefined) {
      storage.setTaskStatus(id, "in_progress");
      storage.completeTask(id, note, []);
    }
    return id;
  };
  add("Add login", "## Result\n\n- Version 1.2 signs in on phones. It also remembers the page.\nMore.");
  add("Add search", "검색이 됩니다. 제목도 찾습니다.");
  add("Add filters");
  const report = reviewReport(storage, { ...WEEK, workspaceId: toodo.id, format: "brief" });
  expect(report).toEqual({
    fileName: "toodo-review-2026-11-02-to-2026-11-08-brief.md",
    mediaType: "text/markdown",
    from: "2026-11-02",
    to: "2026-11-08",
    contents: [
      "# Week review: 2026-11-02 to 2026-11-08", "",
      `Records as of ${at} (2026-11-03 12:00).`, "",
      "## Completed (2)", "",
      "- #1 [feat] Add login: Version 1.2 signs in on phones.",
      "- #2 [feat] Add search: 검색이 됩니다.", "",
      "## Planned (1)", "",
      "- #3 [feat] Add filters", "",
    ].join("\n"),
  });
});

/** The sections of the brief report of `period`, by their headings. */
function briefSections(storage: Storage, workspaceId: number, period: Pick<SaveReviewSummaryRequest, "period" | "from" | "to">): Record<string, string[]> {
  const { contents } = reviewReport(storage, { ...period, workspaceId, format: "brief" });
  return Object.fromEntries(contents.split("\n## ").slice(1).map((section) => {
    const [heading, ...lines] = section.split("\n");
    return [heading, lines.filter((text) => text.startsWith("- "))];
  }));
}

test("the brief report of a month has its weeks' summaries, and titles only for the tasks none covers", () => {
  const { storage, toodo, on, done } = week();
  const [login, search] = [done("Add login", 3), done("Add search", 4)];
  const open = storage.createTask(newTask(toodo, "Plan export")).id;
  on(5);
  saveReviewSummary(storage, summary(toodo.id, {
    lines: [line("**New:** Sign-in\nworks.", [login]), line("**Left:** Export.", [open])],
    topics: [{ name: "Finding things", taskIds: [search] }],
  }));
  // Completed in the week after its summary was written, reopened since, and in a week without a summary.
  const later = done("Add filters", 6);
  storage.reopenTask(login, "Fails on phones", "Reopened");
  const next = done("Add sorting", 12);
  expect(briefSections(storage, toodo.id, { period: "month", from: "2026-11-01" })).toEqual({
    "Week 2026-11-02 to 2026-11-08 (1 completed, 1 still open)": [
      `- **Left:** Export. (still open #${open})`,
      `- Topics: Finding things (#${search})`,
    ],
    "Completed (2)": [`- #${later} [feat] Add filters`, `- #${next} [feat] Add sorting`],
    "Awaiting completion (1)": [`- #${login} [feat] Add login`],
  });
  // Up to 31 days a period is read task by task, and so is a report no summary fits: one of another scope.
  const headings = (days: Partial<SaveReviewSummaryRequest>, workspaceId = toodo.id as number | null) =>
    reviewReport(storage, { period: "custom", from: "2026-11-01", ...days, workspaceId, format: "brief" }).contents;
  expect(headings({ to: "2026-12-01" })).not.toContain("## Week");
  expect(headings({ to: "2026-12-02" })).toContain("## Week");
  expect(headings({ to: "2026-12-02" }, null)).not.toContain("## Week");
});

test("a task of a week in two months is material for the month it was completed in", () => {
  const { storage, toodo, done } = week();
  const [november, december] = [done("Add login", 30), done("Add search", 32)];
  const straddling = { period: "week", from: "2026-11-30" } as const;
  saveReviewSummary(storage, summary(toodo.id, { ...straddling, lines: [line("Sign-in and search work.", [november, december])] }));
  const month = (from: string) => briefSections(storage, toodo.id, { period: "month", from });
  const covered = (id: number) => [`- Sign-in and search work. (completed #${id}; 1 more not counted here)`];
  expect(month("2026-11-01")).toEqual({ "Week 2026-11-30 to 2026-12-06 (1 completed, 0 still open)": covered(november) });
  expect(month("2026-12-01")).toEqual({ "Week 2026-11-30 to 2026-12-06 (1 completed, 0 still open)": covered(december) });
});

test("the brief report of a year takes months' summaries, then weeks', then titles", () => {
  const { storage, toodo, done } = week();
  const [october, november, december, late] = [
    done("Add login", 0), done("Add search", 3), done("Add filters", 32), done("Add sorting", 45),
  ];
  const save = (fields: Partial<SaveReviewSummaryRequest>) => saveReviewSummary(storage, summary(toodo.id, fields));
  save({ lines: [line("The week had search.", [november])] });
  save({ period: "month", from: "2026-11-01", lines: [line("The month had search.", [november])] });
  save({ from: "2026-11-30", lines: [line("Filters work.", [december])] });
  expect(briefSections(storage, toodo.id, { period: "year", from: "2026-01-01" })).toEqual({
    "Month 2026-11-01 to 2026-11-30 (1 completed, 0 still open)": [`- The month had search. (completed #${november})`],
    "Week 2026-11-30 to 2026-12-06 (1 completed, 0 still open)": [`- Filters work. (completed #${december})`],
    "Completed (2)": [`- #${october} [feat] Add login`, `- #${late} [feat] Add sorting`],
  });
});

test("a month without any week's summary is read by its titles and can be summarized", () => {
  const { storage, toodo, on } = week();
  on(3);
  const { id } = storage.createTask(newTask(toodo, "Add login"));
  storage.setTaskStatus(id, "in_progress");
  storage.completeTask(id, "Signs in on phones.", []);
  const month = { period: "month", from: "2026-11-01" } as const;
  expect(briefSections(storage, toodo.id, month)).toEqual({ "Completed (1)": [`- #${id} [feat] Add login`] });
  const saved = saveReviewSummary(storage, summary(toodo.id, { ...month, lines: [line("Sign-in works.", [id])] }));
  expect(getReviewSummary(storage, { ...month, workspaceId: toodo.id })).toEqual(saved);
});
