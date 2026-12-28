import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReviewEntry, ReviewOutcome, Task } from "@/lib/bindings";
import { formatWhen } from "@/lib/timeline";
import {
  chooseOption,
  commit,
  herdr,
  isDisabled,
  localMidnight,
  machineZone,
  mocked,
  renderApp,
  reviewOf,
  setUpApp,
  task,
  toodo,
} from "@/test/app";

/** When the tasks `reviewed` makes reached their outcome. */
const reviewedAt = new Date(2026, 9, 13, 15).getTime() / 1000;

/** A reviewed task of workspace 1 without commits, completed and merged unless `outcome` says otherwise. */
function reviewed(id: number, title: string, overrides: Partial<Task> = {}, outcome: ReviewOutcome = "completed"): ReviewEntry {
  const done: Partial<Task> = outcome === "completed" ? { status: "done", resolution: "merged" } : {};
  return { task: task(id, 1, title, { ...done, ...overrides }), outcome, at: reviewedAt, commits: [], archived: false, pullRequest: null };
}

/**
 * Fourteen completed tasks in every section, the first followed up twice (the second follow-up follows up on the
 * first), and two tasks still open.
 */
function busyWeek(): ReviewEntry[] {
  return [
    ...[1, 2, 3, 4, 5].map((id) => reviewed(id, `Add feature ${id}`)),
    reviewed(6, "Polish #1", { taskType: "fix" }),
    reviewed(7, "Document #6", { taskType: "docs", labels: ["docs"] }),
    ...[8, 9, 10, 11].map((id) => reviewed(id, `Fix bug ${id}`, { taskType: "fix" })),
    reviewed(12, "Compare two caches", { taskType: "rnd" }),
    reviewed(13, "Tidy the scripts", { taskType: "chore" }),
    reviewed(14, "Try a faster parser", {
      taskType: "rnd",
      resolution: "not_adopted",
      completionNote: "Twice as slow. The cache missed too often.",
    }),
    reviewed(15, "Plan the release", {}, "started"),
    reviewed(16, "Draft the guide", {}, "planned"),
  ];
}

/** The numbers of the tasks `scope` shows a row of, in order. */
function shownTasks(scope: HTMLElement): number[] {
  return within(scope)
    .queryAllByRole("button", { name: /^Open #\d+ / })
    .map((button) => Number(/^Open #(\d+) /.exec(button.getAttribute("aria-label") ?? "")?.[1]));
}

describe("App: review", () => {
  setUpApp();

  it("shows the counts above zero and durations of an hour or more, and changes the time zone from the Export menu", async () => {
    const at = Date.now() / 1000 - 60;
    const added = task(1, 1, "Add storage", { status: "done", resolution: "merged" });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(from, to, [
        {
          // Planned three days and started two hours before it was done.
          task: { ...added, milestones: { ...added.milestones, plannedAt: at - 3 * 86400, startedAt: at - 2 * 3600 } },
          outcome: "completed",
          at,
          commits: [{ ...commit(1, "0123456789", "Add the storage schema"), committedAt: at }],
          archived: false,
          pullRequest: null,
        },
      ]),
    );
    mocked.setReviewTimeZone.mockResolvedValue({ status: "ok", data: { timeZone: "Asia/Seoul", configured: "Asia/Seoul" } });
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    const summary = await screen.findByRole("region", { name: "Counts" });
    expect(within(summary).getByText("Completed").nextSibling).toHaveTextContent("1");
    // The commits count though no task links a pull request.
    expect(within(summary).getByText("Commits").nextSibling).toHaveTextContent("1");
    expect(within(summary).queryByText("Ended without changes")).not.toBeInTheDocument();
    expect(within(summary).queryByText("Remaining work")).not.toBeInTheDocument();
    const time = screen.getByRole("region", { name: "Time and plan" });
    expect(within(time).getByText("Median lead time (planned to completed)").nextSibling).toHaveTextContent("3.0d (1 task)");
    expect(within(time).getByText("Median cycle time (started to completed)").nextSibling).toHaveTextContent("2h (1 task)");
    expect(within(time).queryByText("Median active time (started to completed, without pauses)")).not.toBeInTheDocument();
    expect(within(time).queryByText("Median review time (awaiting completion to merged)")).not.toBeInTheDocument();

    // The time zone is not beside the period but behind the Export menu.
    expect(screen.queryByText(/Days are in/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Change time zone" }));
    let form = screen.getByRole("form", { name: "Recap time zone" });
    expect(within(form).getByText(`Days are in ${machineZone} (the server's time zone).`)).toBeInTheDocument();
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form", { name: "Recap time zone" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Change time zone" }));
    form = screen.getByRole("form", { name: "Recap time zone" });
    fireEvent.change(within(form).getByLabelText("Time zone for every device"), { target: { value: "Asia/Seoul" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("form", { name: "Recap time zone" })).not.toBeInTheDocument());
    expect(mocked.setReviewTimeZone).toHaveBeenCalledWith("Asia/Seoul");
  });

  it("leaves out commits, durations, and plan rows without values", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 14, 10));
    const at = new Date(2026, 9, 13, 15).getTime() / 1000;
    // Planned ten minutes before it was done, a day before its due date.
    const onTime = task(1, 1, "Add storage", { status: "done", resolution: "merged", dueDate: "2026-10-14" });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(from, to, [
        from === "2026-10-12"
          ? {
              task: { ...onTime, milestones: { ...onTime.milestones, plannedAt: at - 600, completedAt: at } },
              outcome: "completed",
              at,
              commits: [],
              archived: false,
              pullRequest: null,
            }
          : // An estimate without a start has no active time to compare it with.
            reviewed(2, "Fix login", { estimate: { unit: "hours", amount: 2 } }),
      ]),
    );
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    const plan = await screen.findByRole("region", { name: "Time and plan" });
    expect(within(plan).getByText("Due dates met").nextSibling).toHaveTextContent("1 of 1 (100%)");
    expect(within(plan).queryByText("Estimate vs active time")).not.toBeInTheDocument();
    expect(within(plan).queryByText("Median lead time (planned to completed)")).not.toBeInTheDocument();
    expect(within(plan).queryByRole("list", { name: "Late tasks" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Counts" })).queryByText("Commits")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Previous week" }));
    expect(await screen.findByRole("button", { name: "Open #2 Fix login" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Time and plan" })).not.toBeInTheDocument();
  });

  it("names a reviewed task without a plan in its details and adds an estimate from the review", async () => {
    const at = Date.now() / 1000 - 60;
    const unplanned = task(1, 1, "Add storage", { status: "done" });
    const estimated = { ...unplanned, estimate: { unit: "hours" as const, amount: 2 } };
    let reviewedTask = unplanned;
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(from, to, [{ task: reviewedTask, outcome: "completed", at, commits: [], archived: false, pullRequest: null }]),
    );
    mocked.updateTask.mockImplementation(async () => {
      reviewedTask = estimated;
      return { status: "ok", data: estimated };
    });
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    const completed = await screen.findByRole("region", { name: "Completed" });
    // Without an estimate or a due date there is nothing to compare yet.
    expect(screen.queryByRole("region", { name: "Time and plan" })).not.toBeInTheDocument();
    const details = within(completed).getByRole("button", { name: "Details of #1" });
    expect(details).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(details);
    expect(details).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(within(completed).getByRole("button", { name: "Edit plan of #1: no estimate or due date" }));
    const form = within(completed).getByRole("form", { name: "Edit task #1" });
    expect(within(form).getByLabelText("Estimate of #1")).toHaveFocus();
    fireEvent.change(within(form).getByLabelText("Estimate of #1"), { target: { value: "2" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));

    expect(await within(completed).findByRole("button", { name: "Edit plan of #1: no due date" })).toBeInTheDocument();
    expect(within(completed).queryByRole("form", { name: "Edit task #1" })).not.toBeInTheDocument();
    expect(mocked.updateTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1, estimate: { unit: "hours", amount: 2 }, dueDate: null, criteria: null }),
    );
  });

  it("saves the review as a snapshot and reopens it as it was saved", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 14, 10));
    const at = new Date(2026, 9, 13, 15).getTime() / 1000;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    // Since the review was saved, its completed task was reopened.
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(from, to, [{ task: task(1, 1, "Add storage"), outcome: "started", at, commits: [], archived: false, pullRequest: null }]),
    );
    const summary = {
      id: 7,
      title: "Week review 2026-10-12 to 2026-10-18",
      period: "week" as const,
      from: "2026-10-12",
      to: "2026-10-18",
      timeZone: "Asia/Seoul",
      workspaceId: null,
      label: null,
      start: localMidnight("2026-10-12"),
      end: localMidnight("2026-10-19"),
      savedAt: at + 3600,
      entryCount: 1,
    };
    mocked.saveReviewSnapshot.mockImplementation(async () => {
      mocked.listReviewSnapshots.mockResolvedValue({ status: "ok", data: [summary] });
      return { status: "ok", data: summary };
    });
    const report = (fileName: string, contents: string) => ({
      fileName,
      mediaType: "text/markdown",
      from: "2026-10-12",
      to: "2026-10-18",
      contents,
    });
    mocked.getReviewSnapshot.mockResolvedValue({
      status: "ok",
      data: {
        summary,
        entries: [{ task: task(1, 1, "Add storage", { status: "done" }), outcome: "completed", at, commits: [], archived: false, pullRequest: null }],
        workspaces: [{ id: 1, name: "toodo before renaming" }],
        markdown: report("toodo-review-2026-10-12-to-2026-10-18.md", "# Saved week\n"),
        csv: report("toodo-review-2026-10-12-to-2026-10-18.csv", "Task\r\n"),
      },
    });
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    const remaining = await screen.findByRole("region", { name: "Remaining work" });
    expect(within(remaining).getByText("Started")).toBeInTheDocument();
    // Nothing is saved yet, so there is no saved recap to pick.
    expect(screen.queryByRole("combobox", { name: "Saved recaps" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    expect(screen.getByRole("menuitem", { name: "Change time zone" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Save as snapshot" }));
    // The notice keeps each date of the title in a span of its own, so its text is matched as a whole.
    expect(
      await screen.findByText(
        (_, element) =>
          element?.textContent === 'Saved "Week review 2026-10-12 to 2026-10-18" with 1 task; reopen it from Saved recaps.',
      ),
    ).toBeInTheDocument();
    expect(mocked.saveReviewSnapshot).toHaveBeenCalledWith({
      period: "week",
      from: "2026-10-12",
      to: null,
      workspaceId: null,
      label: null,
      title: null,
    });

    // The option shows the save date as its description, on a line of its own after the title.
    chooseOption(await screen.findByRole("combobox", { name: "Saved recaps" }), /^Week review 2026-10-12 to 2026-10-18\s*Saved 2026-10-13$/);
    expect(await screen.findByRole("heading", { name: "Week review 2026-10-12 to 2026-10-18" })).toBeInTheDocument();
    expect(mocked.getReviewSnapshot).toHaveBeenCalledWith(7);
    expect(screen.getByText(/with days in Asia\/Seoul; it stays as it was when saved/)).toBeInTheDocument();
    const completed = await screen.findByRole("region", { name: "Completed" });
    expect(within(completed).getByText("toodo before renaming")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Remaining work" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Week starting")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    expect(screen.queryByRole("menuitem", { name: "Save as snapshot" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Change time zone" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy as Markdown" }));
    expect(await screen.findByText("Copied as Markdown.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("# Saved week\n");
    expect(mocked.reviewReport).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Back to the live recap" }));
    expect(await screen.findByRole("region", { name: "Remaining work" })).toBeInTheDocument();
  });

  it("reviews the chosen period across workspaces, copies it as Markdown, and downloads it as CSV", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 14, 10));
    const at = new Date(2026, 9, 13, 15).getTime() / 1000;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    const createObjectURL = vi.fn((_blob: Blob) => "blob:review");
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    const downloads: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(
        from,
        to,
        from === "2026-10-12" || from === "2026-01-01"
          ? [
              {
                task: task(1, 1, "Add storage", {
                  status: "done",
                  refs: ["pr:https://github.com/acme/toodo/pull/7"],
                }),
                outcome: "completed",
                at,
                commits: [{ ...commit(1, "0123456789", "Add the storage schema\n\nBody"), committedAt: at }],
                archived: false,
                pullRequest: null,
              },
              { task: task(3, 2, "Fix ssh", { labels: ["infra"] }), outcome: "worked_on", at, commits: [], archived: false, pullRequest: null },
            ]
          : [],
      ),
    );
    mocked.reviewReport.mockImplementation(async ({ format }) => ({
      status: "ok",
      data:
        format === "csv"
          ? { fileName: "toodo-review-2026.csv", mediaType: "text/csv", from: "2026-01-01", to: "2026-12-31", contents: "\uFEFFTask\r\n1,toodo\r\n" }
          : {
              fileName: "toodo-review-2026-10-12-to-2026-10-18.md",
              mediaType: "text/markdown",
              from: "2026-10-12",
              to: "2026-10-18",
              contents: "# Week review: 2026-10-12 to 2026-10-18\n",
            },
    }));
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));

    expect(await screen.findByRole("heading", { name: "Week recap" })).toBeInTheDocument();
    expect(screen.getByLabelText("Week starting")).toHaveValue("2026-10-12");
    const completed = await screen.findByRole("region", { name: "Completed" });
    expect(within(completed).getByText("Add storage")).toBeInTheDocument();
    expect(within(completed).getByText("toodo").parentElement).toHaveTextContent(`toodo · ${formatWhen(at)}`);
    const pullRequest = within(completed).getByRole("link", { name: "Pull request #7" });
    expect(pullRequest).toHaveTextContent("#7");
    expect(pullRequest).toHaveAttribute("href", "https://github.com/acme/toodo/pull/7");
    expect(within(completed).getByRole("button", { name: "Open #1 Add storage" })).toBeInTheDocument();
    // The commits are among the details, folded until asked for.
    expect(within(completed).queryByRole("list", { name: "Commits of #1 this week" })).not.toBeInTheDocument();
    fireEvent.click(within(completed).getByRole("button", { name: "Details of #1" }));
    expect(within(completed).getByRole("list", { name: "Commits of #1 this week" })).toHaveTextContent(
      "0123456Add the storage schema",
    );
    const remaining = screen.getByRole("region", { name: "Remaining work" });
    expect(within(remaining).getByText("Worked on")).toBeInTheDocument();
    expect(within(remaining).getByText("herdr").parentElement).toHaveTextContent(`herdr · ${formatWhen(at)}`);
    expect(mocked.reviewPeriod).toHaveBeenCalledWith("2026-10-12", "2026-10-18");
    const summary = screen.getByRole("region", { name: "Counts" });
    expect(within(summary).getByText("Commits").nextSibling).toHaveTextContent("1");
    expect(within(summary).getByText("Remaining work").nextSibling).toHaveTextContent("1");
    expect(screen.queryByRole("region", { name: /^Completed per/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Time and plan" })).not.toBeInTheDocument();
    fireEvent.click(within(remaining).getByRole("button", { name: "Details of #3" }));
    expect(within(remaining).getByRole("list", { name: "Labels of #3" })).toHaveTextContent("infra");

    chooseOption(screen.getByRole("combobox", { name: "Workspace" }), "herdr");
    expect(screen.queryByRole("region", { name: "Completed" })).not.toBeInTheDocument();
    expect(screen.getByText("No tasks were finished in this week.")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Remaining work" })).toBeInTheDocument();
    expect(screen.getByText(/to 2026-10-18 in herdr\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    chooseOption(screen.getByRole("combobox", { name: "Label" }), "infra");
    expect(screen.queryByRole("region", { name: "Completed" })).not.toBeInTheDocument();
    expect(screen.getByText(/across all workspaces, labelled infra\./)).toBeInTheDocument();
    chooseOption(screen.getByRole("combobox", { name: "Workspace" }), "toodo");
    expect(screen.getByText("No activity matches the filters.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("region", { name: "Completed" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy as Markdown" }));
    expect(await screen.findByText("Copied as Markdown.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("# Week review: 2026-10-12 to 2026-10-18\n");
    expect(mocked.reviewReport).toHaveBeenLastCalledWith({
      period: "week",
      date: null,
      from: "2026-10-12",
      to: null,
      format: "markdown",
      timeZone: null,
      workspaceId: null,
      label: null,
    });

    fireEvent.click(screen.getByRole("button", { name: "Previous week" }));
    expect(await screen.findByText("No recorded activity in this week.")).toBeInTheDocument();
    expect(screen.getByLabelText("Week starting")).toHaveValue("2026-10-05");
    expect(mocked.reviewPeriod).toHaveBeenLastCalledWith("2026-10-05", "2026-10-11");

    fireEvent.click(within(screen.getByRole("group", { name: "Recap period" })).getByRole("button", { name: "Year" }));
    expect(screen.getByRole("heading", { name: "Year recap" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Completed" })).toBeInTheDocument();
    expect(mocked.reviewPeriod).toHaveBeenLastCalledWith("2026-01-01", "2026-12-31");
    const months = screen.getByRole("region", { name: "Completed per month" });
    expect(within(months).getAllByRole("listitem")).toHaveLength(12);
    expect(within(months).getAllByRole("listitem")[9]).toHaveTextContent("2026-101");

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Save as CSV" }));
    expect(await screen.findByText("Downloaded toodo-review-2026.csv")).toBeInTheDocument();
    expect(downloads).toEqual(["toodo-review-2026.csv"]);
    const saved = [...new Uint8Array(await createObjectURL.mock.calls[0][0].arrayBuffer())];
    expect(saved).toEqual([...new TextEncoder().encode("\uFEFFTask\r\n1,toodo\r\n")]);
    expect(mocked.reviewReport).toHaveBeenLastCalledWith(
      expect.objectContaining({ period: "year", from: "2026-01-01", to: null, format: "csv" }),
    );
    click.mockRestore();

    fireEvent.click(screen.getByRole("button", { name: /^toodo/ }));
    expect(await screen.findByRole("heading", { name: "toodo" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Year recap" })).not.toBeInTheDocument();
  });

  it("counts a year by month and a month by week, each row opening its period", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 14, 10));
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) => reviewOf(from, to, busyWeek()));
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    expect(await screen.findByRole("region", { name: "New and changed" })).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("group", { name: "Recap period" })).getByRole("button", { name: "Year" }));
    const months = await screen.findByRole("region", { name: "Completed per month" });
    // The rows take the place of the sections, and the remaining work stays.
    expect(screen.queryByRole("region", { name: "New and changed" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Remaining work" })).toBeInTheDocument();
    fireEvent.click(within(months).getByRole("button", { name: "Open 2026-10: 14 completed" }));

    expect(screen.getByRole("heading", { name: "Month recap" })).toHaveFocus();
    const weeks = await screen.findByRole("region", { name: "Completed per week" });
    expect(mocked.reviewPeriod).toHaveBeenLastCalledWith("2026-10-01", "2026-10-31");
    expect(within(weeks).getAllByRole("listitem")[0]).toHaveTextContent("2026-10-01 to 2026-10-040");
    fireEvent.click(within(weeks).getByRole("button", { name: "Open 2026-10-12 to 2026-10-18: 14 completed" }));

    expect(screen.getByRole("heading", { name: "Week recap" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "New and changed" })).toBeInTheDocument();
    expect(mocked.reviewPeriod).toHaveBeenLastCalledWith("2026-10-12", "2026-10-18");
    expect(screen.queryByRole("region", { name: "Completed per week" })).not.toBeInTheDocument();
  });

  it("keeps the chosen period and filter when a task is opened from the review and the review is reopened", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 14, 10));
    const at = new Date(2026, 9, 13, 15).getTime() / 1000;
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(from, to, [
        { task: task(1, 1, "Add storage", { status: "done" }), outcome: "completed", at, commits: [], archived: false, pullRequest: null },
      ]),
    );
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    expect(await screen.findByRole("heading", { name: "Week recap" })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("group", { name: "Recap period" })).getByRole("button", { name: "Year" }));
    expect(await screen.findByRole("heading", { name: "Year recap" })).toBeInTheDocument();
    chooseOption(screen.getByRole("combobox", { name: "Workspace" }), "toodo");
    expect(screen.getByText(/to 2026-12-31 in toodo\./)).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Open #1 Add storage" }));
    expect(screen.queryByRole("heading", { name: "Year recap" })).not.toBeInTheDocument();

    mocked.reviewPeriod.mockClear();
    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    expect(await screen.findByRole("heading", { name: "Year recap" })).toBeInTheDocument();
    expect(screen.getByText(/to 2026-12-31 in toodo\./)).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Completed" })).toBeInTheDocument();
    expect(mocked.reviewPeriod).toHaveBeenCalledWith("2026-01-01", "2026-12-31");
    expect(mocked.reviewPeriod).not.toHaveBeenCalledWith("2026-10-12", "2026-10-18");
  });

  it("tells why the review could not be copied or exported in the server's words", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn() }, configurable: true });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) => reviewOf(from, to, [reviewed(1, "Add storage")]));
    mocked.reviewReport.mockResolvedValue({
      status: "error",
      error: { kind: "internal", code: "internal", message: "database is locked" },
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    expect(await screen.findByRole("region", { name: "Completed" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Save as CSV" }));
    expect(await screen.findByText("Could not export: database is locked")).toBeInTheDocument();
    expect(click).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy as Markdown" }));
    expect(await screen.findByText("Could not copy: database is locked")).toBeInTheDocument();
    click.mockRestore();
  });

  it("shows pull request snapshots and research conclusions in the year in review", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 14, 10));
    const at = new Date(2026, 5, 1, 15).getTime() / 1000;
    const pullRequest = (number: number, additions: number, reviewCount: number) => ({
      number,
      title: `Pull request ${number}`,
      additions,
      deletions: 10,
      changedFiles: 3,
      mergeCommitSha: null,
      reviewCount,
      reviewerCount: reviewCount,
      firstReviewedAt: null,
    });
    const done = (id: number, title: string, overrides: Partial<Task>) =>
      task(id, 1, title, { status: "done", resolution: "merged", ...overrides });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(from, to, [
        { task: done(1, "Add login", {}), pullRequest: pullRequest(11, 40, 2) },
        { task: done(2, "Rewrite storage", {}), pullRequest: pullRequest(12, 400, 0) },
        { task: done(3, "Try a cache", { taskType: "rnd", resolution: "not_adopted", completionNote: "Twice as slow" }), pullRequest: null },
      ].map(({ task, pullRequest }) => ({ task, pullRequest, outcome: "completed" as const, at, commits: [], archived: false }))),
    );
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    await screen.findByRole("region", { name: "Counts" });
    expect(screen.queryByText("Year in review")).not.toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("group", { name: "Recap period" })).getByRole("button", { name: "Year" }));

    const year = (await screen.findByText("Year in review")).closest("section")!;
    expect(year).toHaveAccessibleName("Year in review");
    expect(within(year).getByText("Merged pull requests").nextSibling).toHaveTextContent("2");
    expect(within(year).getByText("Lines changed").nextSibling).toHaveTextContent("+440 / -20");
    expect(within(year).getByText("Reviews").nextSibling).toHaveTextContent("2on 1 of 2");
    const largest = within(within(year).getByRole("list", { name: "Largest pull requests" })).getAllByRole("listitem");
    expect(largest.map((item) => item.textContent)).toEqual([
      "New featureRewrite storage#12, +400/-10 in 3 files, 0 reviews",
      "New featureAdd login#11, +40/-10 in 3 files, 2 reviews",
    ]);
    const research = within(year).getByRole("list", { name: "Research conclusions" });
    expect(within(research).getByText("Ended without changes")).toBeInTheDocument();
    expect(within(research).getByLabelText("Research conclusion of #3")).toHaveTextContent("Twice as slow");
  });

  it("folds more than ten completed tasks into sections of three threads, with follow-ups and remaining work", async () => {
    const entries = busyWeek();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) => reviewOf(from, to, entries));
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    const changed = await screen.findByRole("region", { name: "New and changed" });
    expect(within(changed).getByRole("heading")).toHaveTextContent("New and changed (7)");
    // The thread with the most follow-ups comes first, then the latest.
    expect(shownTasks(changed)).toEqual([1, 5, 4]);
    expect(shownTasks(screen.getByRole("region", { name: "Fixed" }))).toEqual([11, 10, 9]);
    expect(shownTasks(screen.getByRole("region", { name: "Looked into" }))).toEqual([12]);
    expect(shownTasks(screen.getByRole("region", { name: "Upkeep and checks" }))).toEqual([13]);
    const unchanged = screen.getByRole("region", { name: "Ended without changes" });
    expect(within(unchanged).getByText("Twice as slow.")).toBeInTheDocument();
    const remaining = screen.getByRole("region", { name: "Remaining work" });
    expect(within(remaining).getByRole("heading")).toHaveTextContent("Remaining work (2)");
    expect(shownTasks(remaining)).toEqual([]);
    expect(shownTasks(document.body)).toHaveLength(9);

    const more = within(changed).getByRole("button", { name: "Show 2 more" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    more.focus();
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(more).toHaveAccessibleName("Show less");
    expect(more).toHaveFocus();
    expect(shownTasks(changed)).toEqual([1, 5, 4, 3, 2]);
    for (const button of screen.getAllByRole("button", { name: /^Show \d+ more$/ })) fireEvent.click(button);
    const followUps = within(changed).getByRole("button", { name: "2 follow-ups of #1" });
    expect(followUps).toHaveTextContent("2 follow-ups");
    expect(followUps).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(followUps);
    expect(shownTasks(within(changed).getByRole("list", { name: "2 follow-ups of #1" }))).toEqual([6, 7]);
    // With every fold open, every task shows once.
    expect(shownTasks(document.body).sort((a, b) => a - b)).toEqual(entries.map(({ task }) => task.id));
  });

  it("lists ten or fewer completed tasks in the order given, each with the first sentence of its note", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(from, to, [
        reviewed(3, "Add export", { completionNote: "Exports reach every device. The file keeps its byte order mark." }),
        reviewed(4, "Follow up on #3", { completionNote: "Task #4: merged.\nThe export keeps the time zone. It reads it once." }),
        reviewed(2, "Try a new parser", { taskType: "rnd", resolution: "not_adopted", completionNote: "Twice as slow." }),
      ]),
    );
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    const completed = await screen.findByRole("region", { name: "Completed" });
    expect(within(completed).getByRole("heading")).toHaveTextContent("Completed (3)");
    // The follow-up is listed in its place, not folded under the task it follows up on.
    expect(shownTasks(completed)).toEqual([3, 4, 2]);
    expect(screen.queryByRole("button", { name: /follow-ups? of #/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "New and changed" })).not.toBeInTheDocument();
    expect(within(completed).getByText("Exports reach every device.")).toBeInTheDocument();
    expect(within(completed).getByText("The export keeps the time zone.")).toBeInTheDocument();
    const parser = within(completed).getByRole("button", { name: "Open #2 Try a new parser" }).closest("li")!;
    expect(within(parser).getByText("Ended without changes")).toBeInTheDocument();
    expect(within(parser).getByText("Twice as slow.")).toBeInTheDocument();

    // The details hold the whole note in place of its first sentence.
    fireEvent.click(within(completed).getByRole("button", { name: "Details of #3" }));
    expect(within(completed).getByLabelText("Completion note of #3")).toHaveTextContent(
      "Exports reach every device. The file keeps its byte order mark.",
    );
    expect(within(completed).queryByText("Exports reach every device.")).not.toBeInTheDocument();
  });

  it("says when no task was finished and leaves a deleted task out of the remaining work", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) =>
      reviewOf(from, to, [
        reviewed(1, "Plan the release", {}, "started"),
        { ...reviewed(2, "Drop the old importer", {}, "worked_on"), archived: true },
      ]),
    );
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    expect(await screen.findByText("No tasks were finished in this week.")).toBeInTheDocument();
    expect(screen.getByText("Showing 1 task with activity in this week.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Completed" })).not.toBeInTheDocument();
    const remaining = screen.getByRole("region", { name: "Remaining work" });
    expect(within(remaining).getByRole("heading")).toHaveTextContent("Remaining work (1)");
    expect(shownTasks(remaining)).toEqual([1]);
    expect(within(remaining).getByText("Started")).toBeInTheDocument();
    expect(shownTasks(document.body)).toEqual([1]);
    const summary = screen.getByRole("region", { name: "Counts" });
    expect(within(summary).getByText("Remaining work").nextSibling).toHaveTextContent("1");
    expect(within(summary).queryByText("Completed")).not.toBeInTheDocument();
  });

  it("shows only an empty state when nothing was recorded, after an Export menu disabled while loading", async () => {
    let answer = () => {};
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(
      (from, to) =>
        new Promise((resolve) => {
          answer = () => resolve(reviewOf(from, to, []));
        }),
    );
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    fireEvent.click(await screen.findByRole("button", { name: "Export" }));
    for (const name of ["Save as snapshot", "Copy as Markdown", "Change time zone"]) {
      expect(isDisabled(screen.getByRole("menuitem", { name }))).toBe(true);
    }

    await act(async () => answer());
    expect(await screen.findByText("No recorded activity in this week.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show the week before" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Export" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Counts" })).not.toBeInTheDocument();
  });

  it("offers one Clear filters button when the filters match nothing", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) => reviewOf(from, to, [reviewed(1, "Add storage")]));
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    expect(await screen.findByRole("region", { name: "Completed" })).toBeInTheDocument();
    // No task of the period has a label, so there is none to filter by.
    expect(screen.queryByRole("combobox", { name: "Label" })).not.toBeInTheDocument();
    chooseOption(screen.getByRole("combobox", { name: "Workspace" }), "herdr");
    expect(screen.getByText("No activity matches the filters.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Clear filters" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Show the week before" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("region", { name: "Completed" })).toBeInTheDocument();
  });

  it("opens every fold while printing and folds them again afterwards", async () => {
    const entries = busyWeek();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    mocked.reviewPeriod.mockImplementation(async (from, to) => reviewOf(from, to, entries));
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Recap" }));
    await screen.findByRole("region", { name: "New and changed" });
    expect(shownTasks(document.body)).toHaveLength(9);
    expect(screen.queryByRole("list", { name: "Labels of #7" })).not.toBeInTheDocument();

    fireEvent(window, new Event("beforeprint"));
    expect(shownTasks(document.body).sort((a, b) => a - b)).toEqual(entries.map(({ task }) => task.id));
    // The details are open too, such as the labels of a follow-up and a whole note.
    expect(screen.getByRole("list", { name: "Labels of #7" })).toHaveTextContent("docs");
    expect(screen.getByLabelText("Completion note of #14")).toHaveTextContent("Twice as slow. The cache missed too often.");

    fireEvent(window, new Event("afterprint"));
    expect(shownTasks(document.body)).toHaveLength(9);
    expect(screen.queryByRole("list", { name: "Labels of #7" })).not.toBeInTheDocument();
  });
});
