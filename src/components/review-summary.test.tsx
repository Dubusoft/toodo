import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Review, type ReviewView } from "@/components/review";
import { useDoriConnected } from "@/components/dori-config-panel";
import { loadMarkdown } from "@/components/task-common";
import { commands, type ReviewEntry, type ReviewSummary, type Task, type Workspace } from "@/lib/bindings";
import { I18nProvider, messagesFor } from "@/lib/i18n";
import { noReviewFilter, weekStarting } from "@/lib/review";
import type { ReviewSummaryStatus } from "@/lib/review-summary-request";
import { formatClock, formatDay } from "@/lib/timeline";

vi.mock("@/lib/bindings", () => ({
  commands: {
    reviewPeriod: vi.fn(),
    getReviewSummary: vi.fn(),
    getReviewTimeZone: vi.fn(),
    listReviewSnapshots: vi.fn(),
    getReviewSnapshot: vi.fn(),
    listWorkspaces: vi.fn(),
    listArchive: vi.fn(),
  },
}));

vi.mock("@/components/dori-config-panel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/dori-config-panel")>()),
  useDoriConnected: vi.fn(),
}));

const mocked = vi.mocked(commands);
const ko = messagesFor("ko");
const TOKEN_KEY = "toodo-server-token";
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const week = weekStarting("2026-12-21");
const midnight = (day: string, days = 0) => {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date + days).getTime() / 1000;
};
const start = midnight(week.from);
const end = midnight(week.to, 1);
const workspace: Workspace = { id: 1, name: "web", description: null, repository: null, machine: null, archivedAt: null };

function task(id: number, title: string, overrides: Partial<Task>): Task {
  return {
    id,
    workspaceId: 1,
    taskType: "feat",
    title,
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
  };
}

/** A task of the week, completed and merged unless `outcome` says otherwise. */
function reviewed(id: number, title: string, outcome: ReviewEntry["outcome"] = "completed"): ReviewEntry {
  const done: Partial<Task> = outcome === "completed" ? { status: "done", resolution: "merged" } : {};
  return { task: task(id, title, done), outcome, at: start + id * 3600, commits: [], archived: false, pullRequest: null };
}

/** Twelve completed tasks and one still open. */
const busyWeek = [...Array.from({ length: 12 }, (_, index) => reviewed(index + 1, `Change ${index + 1}`)), reviewed(15, "Plan the release", "started")];
/** Two completed tasks and one still open. */
const quietWeek = [reviewed(1, "Change 1"), reviewed(2, "Change 2"), reviewed(15, "Plan the release", "started")];

/** A summary written three days before the week ended, from the records of then. */
const written: ReviewSummary = {
  period: "week",
  from: week.from,
  to: week.to,
  workspaceId: null,
  lines: [
    { text: "**Login** works on phones.", taskIds: [1, 2, 99], nothingLeft: false },
    { text: "**Export** keeps the dates.", taskIds: [4], nothingLeft: false },
    { text: "**Left** Nothing is left.", taskIds: [], nothingLeft: true },
  ],
  topics: [
    { name: "Login", taskIds: [1, 2, 3] },
    { name: "Export", taskIds: [4] },
    { name: "Planning", taskIds: [15] },
  ],
  otherTaskIds: [5, 6, 7, 8, 9, 10, 11, 12],
  asOf: end - 3 * 86_400,
  writtenAt: end - 3 * 86_400 + 600,
  completedSince: 5,
  reopenedSince: 1,
};

const idle: ReviewSummaryStatus = { connected: true, pending: null };
const writing: ReviewSummaryStatus = { connected: true, pending: { requestedAt: end - 60, state: "writing", secondsLeft: 540 } };
const startView: ReviewView = { period: week, filter: noReviewFilter, snapshotId: null, folds: [], scrollTop: 0 };

/** Whether a button is disabled; Astryx buttons use aria-disabled instead of the native attribute. */
const isDisabled = (element: HTMLElement) => element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true";

/** The numbers of the tasks `scope` shows a row of, in order, read from the buttons that open them. */
const shownTasks = (scope: HTMLElement) =>
  within(scope)
    .queryAllByRole("button")
    .flatMap((button) => {
      const id = Number(/^#(\d+) /.exec(button.getAttribute("aria-label") ?? "")?.[1]);
      return button.getAttribute("aria-label") === ko.review.openTask(id, button.title) ? [id] : [];
    });

/**
 * The server's summary requests: `GET` answers `status()`, and each `POST` is recorded and answered by `answer`. The
 * query of each read is recorded too.
 */
function serve(status: () => ReviewSummaryStatus, answer: () => Response | Promise<Response> = () => Response.json({ ok: true, status: writing })) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const reads: string[] = [];
  const posted: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://toodo.test");
    expect(url.pathname).toBe("/api/supervisor/review-summary");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    if (init?.method !== "POST") {
      reads.push(url.search);
      return Response.json({ ok: true, status: status() });
    }
    posted.push(JSON.parse(String(init.body)));
    return answer();
  }));
  return { reads, posted };
}

function renderReview({
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  view = startView,
  onViewChange,
}: { client?: QueryClient; view?: ReviewView; onViewChange?: (view: ReviewView) => void } = {}) {
  localStorage.setItem("toodo-locale", "ko");
  const onShowTask = vi.fn();
  const rendered = render(
    <I18nProvider>
      <QueryClientProvider client={client}>
        <main>
          <Review view={view} onViewChange={onViewChange} onShowTask={onShowTask} />
        </main>
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { ...rendered, client, onShowTask };
}

beforeAll(async () => {
  await loadMarkdown();
});

beforeEach(() => {
  vi.resetAllMocks();
  mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [workspace] });
  mocked.listArchive.mockResolvedValue({ status: "ok", data: { workspaces: [], tasks: [] } });
  mocked.getReviewTimeZone.mockResolvedValue({ status: "ok", data: { timeZone: zone, configured: null } });
  mocked.listReviewSnapshots.mockResolvedValue({ status: "ok", data: [] });
  mocked.reviewPeriod.mockImplementation(async (from, to) => ({
    status: "ok",
    data: { from, to, start, end, timeZone: zone, entries: busyWeek },
  }));
  mocked.getReviewSummary.mockResolvedValue({ status: "ok", data: null });
  vi.mocked(useDoriConnected).mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Recap summary", () => {
  it("reads the summary and its request without asking, and asks once however often the button is pressed", async () => {
    let answer: (response: Response) => void = () => {};
    const { reads, posted } = serve(() => idle, () => new Promise<Response>((resolve) => (answer = resolve)));
    renderReview();

    const write = await screen.findByRole("button", { name: ko.review.writeSummary });
    expect(screen.getByText(ko.review.summaryUsesLead)).toBeInTheDocument();
    expect(mocked.getReviewSummary).toHaveBeenCalledWith({ period: "week", from: "2026-12-21" });
    expect(reads).toEqual(["?period=week&from=2026-12-21"]);
    expect(posted).toEqual([]);

    fireEvent.click(write);
    expect(isDisabled(write)).toBe(true);
    fireEvent.click(write);
    await waitFor(() => expect(posted).toHaveLength(1));
    answer(Response.json({ ok: true, status: writing }));
    expect(await screen.findByText(ko.review.summaryWriting)).toHaveAttribute("role", "status");
    expect(screen.queryByRole("button", { name: ko.review.writeSummary })).not.toBeInTheDocument();
    expect(posted).toEqual([{ period: "week", from: "2026-12-21" }]);
  });

  it("says when the summary did not arrive, and shows why asking again was refused with the button back", async () => {
    const failed: ReviewSummaryStatus = { connected: true, pending: { requestedAt: end - 900, state: "failed", secondsLeft: 0 } };
    const answers = [Response.json({ ok: false, error: "the lead is busy" }, { status: 400 }), Response.json({ ok: true, status: writing })];
    const { posted } = serve(() => failed, () => answers.shift() ?? Response.json({ ok: true, status: writing }));
    renderReview();

    expect(await screen.findByText(ko.review.summaryFailed)).toHaveAttribute("role", "status");
    const retry = screen.getByRole("button", { name: ko.common.retry });
    fireEvent.click(retry);
    expect(await screen.findByText(ko.review.askSummaryFailed("the lead is busy"))).toHaveAttribute("role", "alert");
    expect(isDisabled(retry)).toBe(false);

    fireEvent.click(retry);
    expect(await screen.findByText(ko.review.summaryWriting)).toBeInTheDocument();
    expect(screen.queryByText(ko.review.askSummaryFailed("the lead is busy"))).not.toBeInTheDocument();
    expect(posted).toHaveLength(2);
  });

  it("asks from the Export menu when ten or fewer tasks were completed, with no button in the page", async () => {
    mocked.reviewPeriod.mockImplementation(async (from, to) => ({
      status: "ok",
      data: { from, to, start, end, timeZone: zone, entries: quietWeek },
    }));
    const { posted } = serve(() => idle);
    renderReview();

    await screen.findByRole("region", { name: ko.review.outcomes.completed });
    fireEvent.click(screen.getByRole("button", { name: ko.review.exportMenu }));
    const item = await screen.findByRole("menuitem", { name: ko.review.writeSummary });
    expect(screen.queryByRole("button", { name: ko.review.writeSummary })).not.toBeInTheDocument();
    expect(posted).toEqual([]);
    fireEvent.click(item);
    expect(await screen.findByText(ko.review.summaryWriting)).toBeInTheDocument();
    expect(posted).toEqual([{ period: "week", from: "2026-12-21" }]);
  });

  it("shows a saved summary without offering another while Dori is not set up, and waits for Dori to connect", async () => {
    vi.mocked(useDoriConnected).mockReturnValue(false);
    mocked.getReviewSummary.mockResolvedValue({ status: "ok", data: written });
    mocked.reviewPeriod.mockImplementation(async (from, to) => ({
      status: "ok",
      data: { from, to, start, end, timeZone: zone, entries: quietWeek },
    }));
    const absent = serve(() => idle);
    const { unmount } = renderReview();

    expect(await screen.findByText("Login", { selector: "strong" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ko.review.rewriteSummary })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: ko.review.exportMenu }));
    expect(screen.queryByRole("menuitem", { name: ko.review.writeSummary })).not.toBeInTheDocument();
    expect(absent.reads).toEqual([]);
    unmount();

    vi.mocked(useDoriConnected).mockReturnValue(true);
    mocked.getReviewSummary.mockResolvedValue({ status: "ok", data: null });
    mocked.reviewPeriod.mockImplementation(async (from, to) => ({
      status: "ok",
      data: { from, to, start, end, timeZone: zone, entries: busyWeek },
    }));
    const disconnected = serve(() => ({ connected: false, pending: null }));
    renderReview();

    const write = await screen.findByRole("button", { name: ko.review.writeSummary });
    expect(isDisabled(write)).toBe(true);
    expect(screen.getByText(ko.review.summaryNeedsDori)).toBeInTheDocument();
    expect(screen.queryByText(ko.review.summaryUsesLead)).not.toBeInTheDocument();
    expect(disconnected.posted).toEqual([]);
  });

  it("opens the tasks a line rests on under it, leaving out those the recap no longer shows", async () => {
    mocked.getReviewSummary.mockResolvedValue({ status: "ok", data: written });
    serve(() => idle);
    const { onShowTask } = renderReview();

    const first = await screen.findByRole("button", { name: ko.review.lineEvidence(1, 2) });
    expect(first).toHaveTextContent(ko.review.evidence(2));
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: ko.review.lineEvidence(2, 1) })).toBeInTheDocument();
    // The line saying that nothing is left rests on no task.
    expect(screen.queryByRole("button", { name: ko.review.lineEvidence(3, 0) })).not.toBeInTheDocument();

    fireEvent.click(first);
    expect(first).toHaveAttribute("aria-expanded", "true");
    const rows = screen.getByRole("list", { name: ko.review.lineEvidence(1, 2) });
    expect(shownTasks(rows)).toEqual([1, 2]);
    fireEvent.click(within(rows).getByRole("button", { name: ko.review.openTask(2, "Change 2") }));
    expect(onShowTask).toHaveBeenCalledWith(2);
  });

  it("says which records the summary was written from and what changed since, and leaves rewriting to a press", async () => {
    mocked.getReviewSummary.mockResolvedValue({ status: "ok", data: written });
    const { posted } = serve(() => idle);
    const { unmount } = renderReview();

    const asOf = ko.review.writtenAsOf(formatClock(written.asOf, "ko"));
    expect(await screen.findByText(asOf, { exact: false })).toHaveTextContent(
      [asOf, ko.review.completedSince(5), ko.review.reopenedSince(1)].join(" · "),
    );
    expect(screen.getByRole("button", { name: ko.review.rewriteSummary })).toBeInTheDocument();
    expect(posted).toEqual([]);
    unmount();

    // Written after the week ended, from its whole record, it says when.
    const later = { ...written, asOf: end + 3600, writtenAt: end + 3600, completedSince: 0, reopenedSince: 0 };
    mocked.getReviewSummary.mockResolvedValue({ status: "ok", data: later });
    renderReview();
    const writtenOn = ko.review.writtenOn(formatDay(later.writtenAt, undefined, "ko"));
    expect(await screen.findByText(writtenOn)).toBeInTheDocument();
  });

  it("groups more than ten completed tasks by the summary's topics, folded, with the tasks no topic has last", async () => {
    mocked.getReviewSummary.mockResolvedValue({ status: "ok", data: written });
    serve(() => idle);
    renderReview();

    const completed = await screen.findByRole("region", { name: ko.review.outcomes.completed });
    const topics = within(completed).getAllByRole("button", { expanded: false });
    // The topic whose only task is still open is left out.
    expect(topics.map((topic) => topic.textContent)).toEqual(["Login (3)", "Export (1)", `${ko.review.otherTopic} (8)`]);
    expect(shownTasks(completed)).toEqual([]);
    expect(screen.queryByRole("region", { name: ko.review.sections.changed })).not.toBeInTheDocument();

    fireEvent.click(topics[2]);
    expect(shownTasks(within(completed).getByRole("region", { name: ko.review.otherTopic }))).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("brings every fold and the scroll position back when the page comes back with the view it reported", async () => {
    mocked.getReviewSummary.mockResolvedValue({ status: "ok", data: written });
    serve(() => idle);
    const onViewChange = vi.fn();
    const { client, unmount } = renderReview({ onViewChange });

    fireEvent.click(await screen.findByRole("button", { name: ko.review.lineEvidence(1, 2) }));
    const completed = screen.getByRole("region", { name: ko.review.outcomes.completed });
    fireEvent.click(within(completed).getByRole("button", { name: "Login (3)" }));
    fireEvent.click(within(within(completed).getByRole("region", { name: "Login" })).getByRole("button", { name: ko.review.taskDetails(1) }));
    // The same task under the line folds apart from its row in the topic.
    const evidence = screen.getByRole("list", { name: ko.review.lineEvidence(1, 2) });
    expect(within(evidence).getByRole("button", { name: ko.review.taskDetails(1) })).toHaveAttribute("aria-expanded", "false");
    screen.getByRole("main").scrollTop = 640;
    unmount();

    expect(onViewChange).toHaveBeenCalledTimes(1);
    const left: ReviewView = onViewChange.mock.calls[0][0];
    expect(left).toEqual({
      period: week,
      filter: noReviewFilter,
      snapshotId: null,
      folds: ["evidence:0", "topic:Login", "topic:Login/details:1"],
      scrollTop: 640,
    });

    renderReview({ client, view: left });
    expect(screen.getByRole("main").scrollTop).toBe(640);
    expect(screen.getByRole("button", { name: ko.review.lineEvidence(1, 2) })).toHaveAttribute("aria-expanded", "true");
    const back = screen.getByRole("region", { name: ko.review.outcomes.completed });
    expect(within(back).getByRole("button", { name: "Login (3)" })).toHaveAttribute("aria-expanded", "true");
    const login = within(back).getByRole("region", { name: "Login" });
    expect(within(login).getByRole("button", { name: ko.review.taskDetails(1) })).toHaveAttribute("aria-expanded", "true");
    expect(within(back).getByRole("button", { name: "Export (1)" })).toHaveAttribute("aria-expanded", "false");
  });
});
