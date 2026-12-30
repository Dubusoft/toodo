import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MANUAL_START_REQUEST_ID } from "@/lib/api";
import type { ManualLaneStartReply, Task } from "@/lib/bindings";
import { listenForLaneScreen, settleLaneScreenRequest, type LaneScreenRequest } from "@/lib/lane-screen";
import { formatFull, formatWhen } from "@/lib/timeline";
import {
  chooseAction,
  chooseOption,
  criterion,
  findAlert,
  isDisabled,
  mocked,
  openDetails,
  openOptions,
  renderApp,
  renderWorkspace,
  row,
  setUpApp,
  task,
  taskList,
  toodo,
} from "@/test/app";

const TOKEN_KEY = "toodo-server-token";

/**
 * Signs the app in and answers its web Starts (`POST /api/tasks/:id/manual-start`) with `answers` in turn, a thrown
 * error standing for a request that got no answer; returns the Starts asked for.
 */
function answerStarts(...answers: (Response | Error)[]) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const starts: { path: string; authorization: string | null; requestId: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      if (!path.endsWith("/manual-start")) return new Response("Not found", { status: 404 });
      const { requestId } = JSON.parse(String(init.body)) as { requestId: string };
      starts.push({ path, authorization: new Headers(init.headers).get("authorization"), requestId });
      const answer = answers.shift() ?? new Error("no answer left");
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  );
  return starts;
}

/**
 * The requests to show a lane on the Agents page's lane screen (`showLaneScreen`) made while the test runs, each
 * settled as the test ends.
 */
function laneScreenRequests(): LaneScreenRequest[] {
  const requests: LaneScreenRequest[] = [];
  const stop = listenForLaneScreen((request) => requests.push(request));
  onTestFinished(() => {
    stop();
    for (const request of requests) settleLaneScreenRequest(request.laneKey);
  });
  return requests;
}

const lanePlanned = task(1, 1, "Add login");
const laneStarted: Task = { ...lanePlanned, status: "in_progress", refs: ["lane:wm-1-0a1b2c3d4e"] };
const startedReply = () => Response.json({ outcome: "started", task: laneStarted, laneKey: "wm-1-0a1b2c3d4e" } satisfies ManualLaneStartReply);

describe("App: task status and completion", () => {
  setUpApp();

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem(TOKEN_KEY);
  });

  it("shows command errors returned by the backend", async () => {
    mocked.listWorkspaces.mockResolvedValue({
      status: "error",
      error: { kind: "internal", code: "internal", message: "database is locked" },
    });
    renderApp();

    // In the sidebar's workspace list, and in the main view for a phone, whose sidebar is a closed drawer.
    expect(await within(screen.getByRole("main")).findByRole("alert")).toHaveTextContent("database is locked");
    expect(within(screen.getByRole("region", { name: "Machines" })).getByRole("alert")).toHaveTextContent("database is locked");
  });

  it("starts a task in a lane whose agent waits for the owner, then shows it in progress", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [lanePlanned] });
    const requests = laneScreenRequests();
    const starts = answerStarts(startedReply());
    await renderWorkspace();

    const start = await screen.findByRole("button", { name: "Start #1" });
    await waitFor(() => expect(isDisabled(start)).toBe(false));
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [laneStarted] });
    fireEvent.click(start);

    // Once the server names the lane, the app moves to its screen on the Agents page.
    await waitFor(() => expect(requests).toEqual([{ laneKey: "wm-1-0a1b2c3d4e", task: 1, start: true }]));
    expect(starts).toEqual([
      { path: "/api/tasks/1/manual-start", authorization: "Bearer secret", requestId: expect.stringMatching(MANUAL_START_REQUEST_ID) },
    ]);
    expect(mocked.startTask).not.toHaveBeenCalled();
  });

  it("shows why a task could not be started, and starts afresh the next time", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [lanePlanned] });
    const starts = answerStarts(
      new Response("Toodo API: workspace toodo runs on mac-mini, which is not connected.\n", { status: 409 }),
      Response.json({ outcome: "held", detail: "3 of 3 lanes busy" } satisfies ManualLaneStartReply),
    );
    await renderWorkspace();

    const start = await screen.findByRole("button", { name: "Start #1" });
    await waitFor(() => expect(isDisabled(start)).toBe(false));
    fireEvent.click(start);
    // Said in the row, and above the task in its details.
    expect(await within(row("Add login")).findByRole("alert")).toHaveTextContent("workspace toodo runs on mac-mini, which is not connected.");
    const details = await screen.findByRole("complementary", { name: "Task details" });
    const failed = () => within(details).getAllByRole("alert")[0];
    await waitFor(() => expect(failed()).toHaveTextContent("workspace toodo runs on mac-mini, which is not connected."));
    expect(within(row("Add login")).getByText("Ready")).toBeInTheDocument();

    // No machine has room: nothing started and nothing was queued.
    fireEvent.click(within(row("Add login")).getByRole("button", { name: "Start #1" }));
    await waitFor(() => expect(within(row("Add login")).getByRole("alert")).toHaveTextContent("3 of 3 lanes busy"));
    await waitFor(() => expect(failed()).toHaveTextContent("3 of 3 lanes busy"));
    expect(within(row("Add login")).getByText("Ready")).toBeInTheDocument();
    expect(starts).toHaveLength(2);
    expect(starts[1].requestId).not.toBe(starts[0].requestId);
  });

  it("asks for the same lane again after a start that got no answer", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [lanePlanned] });
    const requests = laneScreenRequests();
    const starts = answerStarts(new TypeError("Failed to fetch"), startedReply());
    await renderWorkspace();

    const start = await screen.findByRole("button", { name: "Start #1" });
    await waitFor(() => expect(isDisabled(start)).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(within(row("Add login")).getByRole("alert")).toBeInTheDocument());

    // The lost request may have opened a lane, so the retry names the same attempt.
    const again = within(row("Add login")).getByRole("button", { name: "Start #1" });
    await waitFor(() => expect(isDisabled(again)).toBe(false));
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [laneStarted] });
    fireEvent.click(again);

    await waitFor(() => expect(requests).toEqual([{ laneKey: "wm-1-0a1b2c3d4e", task: 1, start: true }]));
    expect(starts.map((asked) => asked.requestId)).toEqual([starts[0].requestId, starts[0].requestId]);
  });

  const paused: Task = {
    ...lanePlanned,
    milestones: { ...lanePlanned.milestones, startedAt: 1760100000, pausedAt: 1760200000 },
  };

  it("resumes a paused task without a lane ref through the manual lane start", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [paused] });
    const requests = laneScreenRequests();
    const starts = answerStarts(startedReply());
    await renderWorkspace();

    const resume = await screen.findByRole("button", { name: "Resume #1" });
    await waitFor(() => expect(isDisabled(resume)).toBe(false));
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [{ ...laneStarted, milestones: paused.milestones }] });
    fireEvent.click(resume);

    await waitFor(() => expect(requests).toEqual([{ laneKey: "wm-1-0a1b2c3d4e", task: 1, start: true }]));
    expect(starts).toEqual([
      { path: "/api/tasks/1/manual-start", authorization: "Bearer secret", requestId: expect.stringMatching(MANUAL_START_REQUEST_ID) },
    ]);
    expect(mocked.startTask).not.toHaveBeenCalled();
  });

  it("resumes a paused task of an autopilot lane directly, without opening a lane", async () => {
    const autopilot: Task = { ...paused, refs: ["lane:ap-1"] };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [autopilot] });
    mocked.startTask.mockResolvedValue({ status: "ok", data: { ...autopilot, status: "in_progress" } });
    const starts = answerStarts();
    await renderWorkspace();

    const resume = await screen.findByRole("button", { name: "Resume #1" });
    await waitFor(() => expect(isDisabled(resume)).toBe(false));
    fireEvent.click(resume);

    await waitFor(() => expect(mocked.startTask).toHaveBeenCalledWith(1, null, null));
    expect(starts).toEqual([]);
    expect(screen.queryByRole("complementary", { name: "Task details" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Lane details" })).toBeNull();
  });

  it("asks autopilot to resume a paused task marked for it, which then waits to start", async () => {
    const autopilot: Task = { ...paused, autopilot: true, autopilotAt: 1760000000, refs: ["lane:ap-1"] };
    const waiting: Task = { ...autopilot, resumeRequestedAt: 1760300000 };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [autopilot] });
    mocked.requestResume.mockResolvedValue({ status: "ok", data: waiting });
    const starts = answerStarts();
    await renderWorkspace();

    const resume = await screen.findByRole("button", { name: "Resume #1" });
    await waitFor(() => expect(isDisabled(resume)).toBe(false));
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [waiting] });
    fireEvent.click(resume);

    const waits = await screen.findByRole("button", { name: "#1 is waiting to start" });
    expect(isDisabled(waits)).toBe(true);
    expect(mocked.requestResume.mock.calls).toEqual([[1]]);
    expect(mocked.startTask).not.toHaveBeenCalled();
    expect(starts).toEqual([]);
  });

  it("keeps a task in progress and says why when its agent did not stop, and pauses it on the next try", async () => {
    const working: Task = { ...lanePlanned, status: "in_progress", refs: ["lane:ap-1"] };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [working] });
    mocked.pauseTask.mockResolvedValueOnce({ status: "error", error: { kind: "external", code: "laneUnreachable", message: "disconnected" } });
    await renderWorkspace();

    fireEvent.click(await screen.findByRole("button", { name: "Add login" }));
    const details = await screen.findByRole("complementary", { name: "Task details" });
    const pause = () => within(details).getByRole("button", { name: "Pause #1" });
    await waitFor(() => expect(isDisabled(pause())).toBe(false));
    fireEvent.click(pause());
    expect(await within(details).findByText(/^The machine the agent works on is not connected/)).toHaveAttribute("role", "alert");

    mocked.pauseTask.mockResolvedValue({ status: "ok", data: { ...paused, refs: working.refs } });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [{ ...paused, refs: working.refs }] });
    await waitFor(() => expect(isDisabled(pause())).toBe(false));
    fireEvent.click(pause());
    expect((await screen.findAllByRole("button", { name: "Resume #1" })).length).toBeGreaterThan(0);
    expect(within(details).queryByText(/^The machine the agent works on is not connected/)).toBeNull();
  });

  it("starts only the status when the server runs no supervisor", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [lanePlanned] });
    mocked.startTask.mockResolvedValue({ status: "ok", data: { ...lanePlanned, status: "in_progress" } });
    const starts = answerStarts(
      Response.json({ code: "no-supervisor", message: "Toodo API: no lane can open." }, { status: 503 }),
    );
    await renderWorkspace();

    const start = await screen.findByRole("button", { name: "Start #1" });
    await waitFor(() => expect(isDisabled(start)).toBe(false));
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [{ ...lanePlanned, status: "in_progress" }] });
    fireEvent.click(start);

    await waitFor(() => expect(mocked.startTask).toHaveBeenCalledWith(1, null, null));
    await waitFor(() => expect(within(row("Add login")).getByText("In progress")).toBeInTheDocument());
    expect(starts).toHaveLength(1);
    expect(within(row("Add login")).queryByRole("alert")).toBeNull();
  });

  it("shows why a task could not be completed", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [
        task(1, 1, "Add login", {
          status: "in_review",
        }),
      ],
    });
    mocked.completeTask.mockResolvedValue({
      status: "error",
      error: { kind: "rejected", code: "rejected", message: "pull request https://github.com/acme/toodo/pull/12 is not merged yet" },
    });
    await renderWorkspace();

    fireEvent.click(await screen.findByRole("button", { name: "Complete #1" }));

    expect(await findAlert()).toHaveTextContent("is not merged yet");
    expect(within(row("Add login")).getByText("Awaiting completion")).toBeInTheDocument();
    expect(isDisabled(screen.getByRole("button", { name: "Complete #1" }))).toBe(false);
  });

  it("checks a manual criterion with evidence and unchecks it", async () => {
    const docs = criterion(7, "Docs reviewed");
    const started = task(1, 1, "Add search", { status: "in_progress", criteria: [docs] });
    const checked = {
      ...started,
      criteria: [{ ...docs, state: "met" as const, evidence: "Read by Ada", checkedBy: "user" as const, checkedAt: 1760000000 }],
    };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [started] });
    mocked.checkCriterion.mockResolvedValue({ status: "ok", data: checked });
    await renderWorkspace();

    const details = await openDetails("Add search");
    const criteria = within(details).getByRole("list", { name: "Criteria of #1" });
    const box = () => within(criteria).getByRole("checkbox", { name: "Check criterion 7 of #1" });
    expect(box()).not.toBeChecked();
    fireEvent.click(box());
    // Checking asks for the evidence before anything is saved.
    expect(mocked.checkCriterion).not.toHaveBeenCalled();
    fireEvent.change(within(criteria).getByLabelText("Evidence for criterion 7"), {
      target: { value: " Read by Ada " },
    });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [checked] });
    fireEvent.click(within(criteria).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(within(criteria).queryByLabelText("Evidence for criterion 7")).not.toBeInTheDocument());
    expect(mocked.checkCriterion).toHaveBeenCalledWith(1, 7, true, "Read by Ada");
    expect(box()).toBeChecked();
    expect(within(criteria).getByText(/^Read by Ada · Checked by you/)).toBeInTheDocument();

    // Unchecking saves right away.
    mocked.checkCriterion.mockResolvedValue({ status: "ok", data: started });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [started] });
    fireEvent.click(box());

    await waitFor(() => expect(box()).not.toBeChecked());
    expect(mocked.checkCriterion).toHaveBeenLastCalledWith(1, 7, false, null);
  });

  describe("closing a note", () => {
    const blocker = {
      id: 5, kind: "blocker" as const, body: "Need a test account", at: 1760000000, author: "agent" as const,
      decidedBy: null, closedAt: null, closedBy: null, closedNote: null,
    };
    const blocked = task(1, 1, "Add search", { status: "in_progress", notes: [blocker] });
    const resolvedWith = (closedNote: string) => ({ ...blocked, notes: [{ ...blocker, closedAt: 1760000600, closedNote }] });

    /** Opens the form that resolves the blocker, with `text` typed in. */
    async function writeResolution(text: string) {
      mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
      mocked.listTasks.mockResolvedValue({ status: "ok", data: [blocked] });
      await renderWorkspace();
      const details = await openDetails("Add search");
      fireEvent.click(await within(details).findByRole("button", { name: "Resolve blocker: Need a test account" }));
      fireEvent.change(within(details).getByLabelText("How it was resolved (optional)"), { target: { value: text } });
      return details;
    }

    it("moves a resolved blocker to the folded group with what was written", async () => {
      const details = await writeResolution(" The provider sent one ");
      const resolved = resolvedWith("The provider sent one");
      mocked.closeNote.mockResolvedValue({ status: "ok", data: resolved });
      mocked.listTasks.mockResolvedValue({ status: "ok", data: [resolved] });
      fireEvent.click(within(details).getByRole("button", { name: "Resolve blocker" }));

      const folded = await within(details).findByText("Resolved blockers (1)");
      expect(mocked.closeNote).toHaveBeenCalledWith(1, 5, "The provider sent one");
      expect(folded.closest("details")).toHaveTextContent("The provider sent one");
      expect(within(details).queryByRole("button", { name: /^Resolve blocker/ })).not.toBeInTheDocument();
      expect(within(details).queryByText(/already resolved elsewhere/)).not.toBeInTheDocument();
    });

    it("shows the latest state and says why when the blocker was resolved elsewhere first", async () => {
      const details = await writeResolution("Mine");
      mocked.closeNote.mockResolvedValue({
        status: "error",
        error: { kind: "rejected", code: "rejected", message: "note 5 is already closed; use get_task 1" },
      });
      mocked.listTasks.mockResolvedValue({ status: "ok", data: [resolvedWith("Theirs")] });
      fireEvent.click(within(details).getByRole("button", { name: "Resolve blocker" }));

      expect(await within(details).findByText("This blocker was already resolved elsewhere")).toBeInTheDocument();
      expect(within(details).getByText(/^What you wrote was not saved/)).toBeInTheDocument();
      expect(within(details).getByText("Resolved blockers (1)").closest("details")).toHaveTextContent("Theirs");
      expect(within(details).queryByText(/get_task/)).not.toBeInTheDocument();
      expect(within(details).queryByRole("button", { name: /^Resolve blocker/ })).not.toBeInTheDocument();
    });
  });

  it("marks a failed manual criterion as failed beside its checkbox", async () => {
    const failed = task(1, 1, "Add search", {
      status: "in_progress",
      criteria: [
        criterion(7, "Docs reviewed", { state: "failed", checkedBy: "user", checkedAt: 1760000000 }),
        criterion(8, "Demo recorded"),
      ],
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [failed] });
    await renderWorkspace();

    // The row counts the failure; the details sheet marks the criterion.
    await within(await taskList()).findByRole("button", { name: "Add search" });
    expect(row("Add search")).toHaveTextContent("0/2 criteria met1 failed");
    const details = await openDetails("Add search");
    const criteria = within(details).getByRole("list", { name: "Criteria of #1" });
    const [failedItem, pendingItem] = within(criteria).getAllByRole("listitem");
    expect(within(failedItem).getByRole("img", { name: "Failed" })).toBeInTheDocument();
    expect(within(failedItem).getByRole("checkbox")).not.toBeChecked();
    expect(within(pendingItem).queryByRole("img")).not.toBeInTheDocument();
  });

  it("completes a task whose criteria are all met with the enabled green Complete button", async () => {
    const met = { state: "met" as const, checkedAt: 1760000000 };
    const awaiting = task(1, 1, "Add search", {
      status: "in_review",
      criteria: [
        criterion(1, "Health check answers", {
          ...met,
          kind: "url",
          target: "https://example.com/health",
          checkedBy: "toodo",
        }),
        criterion(2, "Docs reviewed", { ...met, checkedBy: "user", evidence: "Read by Ada" }),
      ],
    });
    const done = { ...awaiting, status: "done" as const, resolution: "completed" as const };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [awaiting] });
    mocked.completeTask.mockResolvedValue({ status: "ok", data: done });
    await renderWorkspace();

    const tasks = await taskList();
    expect(within(row("Add search")).getByText("Awaiting completion")).toBeInTheDocument();
    const complete = within(tasks).getByRole("button", { name: "Complete #1" });
    expect(isDisabled(complete)).toBe(false);
    expect(complete).toHaveClass("bg-emerald-100");
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [done] });
    fireEvent.click(complete);

    expect(await within(tasks).findByRole("button", { name: "Done 1" })).toBeInTheDocument();
    expect(mocked.completeTask).toHaveBeenCalledWith(1, null, null);
    expect(within(tasks).queryByRole("button", { name: "Complete #1" })).not.toBeInTheDocument();
  });

  it("asks for a completion note on a done task and saves it", async () => {
    const done = task(1, 1, "Add login", { status: "done" });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [done] });
    await renderWorkspace();

    fireEvent.click(await within(await taskList()).findByRole("button", { name: "Done 1" }));
    const details = await openDetails("Add login");
    await chooseAction(1, "Add completion note to #1", details);
    const save = within(details).getByRole("button", { name: "Save note" });
    expect(isDisabled(save)).toBe(true);

    const noted = { ...done, completionNote: "Cut sign-in time in half" };
    mocked.setCompletionNote.mockResolvedValue({ status: "ok", data: noted });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [noted] });
    fireEvent.change(screen.getByRole("textbox", { name: "Completion note for #1" }), {
      target: { value: "Cut sign-in time in half" },
    });
    fireEvent.click(save);

    expect(await screen.findByLabelText("Completion note of #1")).toHaveTextContent("Cut sign-in time in half");
    expect(screen.queryByRole("textbox", { name: "Completion note for #1" })).not.toBeInTheDocument();
    expect(mocked.setCompletionNote).toHaveBeenCalledWith(1, "Cut sign-in time in half");
  });

  it("shows a done task's conclusion first in its details, before what it set out to do", async () => {
    const done = task(1, 1, "Speed up sign-in", {
      status: "done",
      resolution: "completed",
      description: "Measure where sign-in spends its time.",
      completionNote: "Sign-in takes half as long. The mobile app is not measured yet.",
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [done] });
    await renderWorkspace();

    fireEvent.click(await within(await taskList()).findByRole("button", { name: "Done 1" }));
    const details = await openDetails("Speed up sign-in");
    const conclusion = within(details).getByRole("region", { name: "Conclusion" });
    expect(within(conclusion).getByLabelText("Completion note of #1")).toHaveTextContent("Sign-in takes half as long.");
    // The fold's line starts with the description too.
    const [description, whole] = await within(details).findAllByText("Measure where sign-in spends its time.");
    expect(whole.closest("details")).not.toHaveAttribute("open");
    expect(conclusion.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("lists a task's documents in its details and opens one in the app", async () => {
    const studied = task(1, 1, "Compare caches", { status: "in_progress" });
    const report = {
      id: 5,
      taskId: 1,
      name: "report.md",
      source: "lane:cache-study",
      revision: 1,
      length: 27,
      createdAt: 1_750_000_000,
      updatedAt: 1_750_000_000,
    };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [studied] });
    mocked.listTaskDocuments.mockResolvedValue({ status: "ok", data: [report] });
    mocked.getTaskDocument.mockResolvedValue({
      status: "ok",
      data: { document: report, text: "# Findings\n\nThe second cache wins", nextOffset: null },
    });
    await renderWorkspace();

    const details = await openDetails("Compare caches");
    const documents = await within(details).findByRole("list", { name: "Documents of #1" });
    fireEvent.click(within(documents).getByRole("button", { name: /^report\.md/ }));
    const viewer = await screen.findByRole("dialog", { name: "report.md" });
    expect(await within(viewer).findByRole("heading", { name: "Findings" })).toBeInTheDocument();
    expect(within(viewer).getByText("The second cache wins")).toBeInTheDocument();
    expect(mocked.listTaskDocuments).toHaveBeenCalledWith(1);
    expect(mocked.getTaskDocument).toHaveBeenCalledWith(5, 0, null);
  });

  it("shows work completed without a pull request and its ready dependent", async () => {
    const shipped = task(1, 1, "Deploy configuration", {
      status: "done", resolution: "completed", completionNote: "Deployed directly",
    });
    const dependent = task(2, 1, "Verify configuration", { dependsOn: [1] });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [shipped, dependent] });
    await renderWorkspace();

    fireEvent.click(await within(await taskList()).findByRole("button", { name: "Done 1" }));

    expect(within(row("Deploy configuration")).getByText("Completed")).toBeInTheDocument();
    expect(within(row("Verify configuration")).getByText("Ready")).toBeInTheDocument();
  });

  it("concludes research without merging and releases its dependents", async () => {
    const research = task(1, 1, "Try a new cache", {
      taskType: "rnd",
      status: "in_review",
    });
    const dependent = task(2, 1, "Use the new cache", { dependsOn: [1] });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [research, dependent] });
    await renderWorkspace();

    await chooseAction(1, "Conclude #1 without completing");
    const conclude = screen.getByRole("button", { name: "Conclude as not adopted" });
    expect(isDisabled(conclude)).toBe(true);

    const concluded: Task = {
      ...research,
      status: "done",
      resolution: "not_adopted",
      completionNote: "Twice as slow as the current cache",
    };
    mocked.concludeTask.mockResolvedValue({ status: "ok", data: concluded });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [concluded, dependent] });
    fireEvent.change(screen.getByRole("textbox", { name: "Conclusion of #1" }), {
      target: { value: "  Twice as slow as the current cache " },
    });
    fireEvent.click(conclude);

    // Concluded research is done, so it moves to the folded Done section.
    fireEvent.click(await within(await taskList()).findByRole("button", { name: "Done 1" }));
    expect(mocked.concludeTask).toHaveBeenCalledWith(1, "Twice as slow as the current cache", "not_adopted", null);
    expect(within(row("Try a new cache")).getByText("Not adopted")).toBeInTheDocument();
    expect(screen.queryByRole("note", { name: "Blocked prerequisites of #2" })).toBeNull();
    expect(isDisabled(screen.getByRole("button", { name: "Start #2" }))).toBe(false);
    const details = await openDetails("Try a new cache");
    expect(within(details).getByLabelText("Completion note of #1")).toHaveTextContent(
      "Twice as slow as the current cache",
    );
  });

  it("concludes a planned task as not adopted without starting it", async () => {
    const prerequisite = task(1, 1, "Pick a cache");
    const idea = task(2, 1, "Try a second cache", { dependsOn: [1] });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [prerequisite, idea] });
    const starts = answerStarts();
    await renderWorkspace();

    await chooseAction(2, "Conclude #2 without completing");
    const concluded: Task = { ...idea, status: "done", resolution: "not_adopted", completionNote: "Not needed" };
    mocked.concludeTask.mockResolvedValue({ status: "ok", data: concluded });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [prerequisite, concluded] });
    fireEvent.change(screen.getByRole("textbox", { name: "Conclusion of #2" }), { target: { value: "Not needed" } });
    fireEvent.click(screen.getByRole("button", { name: "Conclude as not adopted" }));

    fireEvent.click(await within(await taskList()).findByRole("button", { name: "Done 1" }));
    expect(mocked.concludeTask).toHaveBeenCalledWith(2, "Not needed", "not_adopted", null);
    expect(starts).toEqual([]);
    expect(within(row("Try a second cache")).getByText("Not adopted")).toBeInTheDocument();
  });

  it("reopens a done task with a reason and shows it paused and reopened", async () => {
    const done = task(1, 1, "Add login", {
      status: "done",
      resolution: "merged",
      milestones: { plannedAt: 100, startedAt: 200, reviewAt: null, completedAt: 300, reopenedAt: null, pausedAt: null, lastReviewAt: null, activeSeconds: 100, pauseCount: 0 },
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [done] });
    await renderWorkspace();

    fireEvent.click(await within(await taskList()).findByRole("button", { name: "Done 1" }));
    const details = await openDetails("Add login");
    fireEvent.click(within(details).getByRole("button", { name: "Reopen #1" }));
    const reopen = within(details).getByRole("button", { name: "Reopen" });
    expect(isDisabled(reopen)).toBe(true);

    const reopened: Task = {
      ...done,
      status: "planned",
      resolution: null,
      milestones: { ...done.milestones, completedAt: null, reopenedAt: 400, pausedAt: 400 },
    };
    mocked.reopenTask.mockResolvedValue({ status: "ok", data: reopened });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [reopened] });
    fireEvent.change(within(details).getByRole("textbox", { name: "Reason to reopen #1" }), {
      target: { value: " Missed the logout case " },
    });
    fireEvent.click(reopen);

    expect(await within(details).findByRole("button", { name: "Resume #1" })).toBeInTheDocument();
    expect(mocked.reopenTask).toHaveBeenCalledWith(1, "Missed the logout case");
    expect(within(details).getByLabelText("Timeline of #1")).toHaveTextContent("Reopened");
  });

  it("corrects the outcome of a done task with a note", async () => {
    const done = task(1, 1, "Add login", { status: "done", resolution: "merged" });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [done] });
    await renderWorkspace();

    fireEvent.click(await within(await taskList()).findByRole("button", { name: "Done 1" }));
    const details = await openDetails("Add login");
    await chooseAction(1, "Change outcome of #1", details);
    const outcome = within(details).getByRole("combobox", { name: "New outcome of #1" });
    expect(within(openOptions(outcome)).queryByRole("option", { name: "Merged" })).not.toBeInTheDocument();

    const corrected: Task = { ...done, resolution: "not_adopted", completionNote: "Reverted the next day" };
    mocked.setTaskOutcome.mockResolvedValue({ status: "ok", data: corrected });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [corrected] });
    chooseOption(outcome, /^Not adopted/);
    fireEvent.change(within(details).getByRole("textbox", { name: "Outcome note of #1" }), {
      target: { value: "Reverted the next day" },
    });
    fireEvent.click(within(details).getByRole("button", { name: "Change outcome" }));

    expect(await within(details).findByLabelText("Completion note of #1")).toHaveTextContent("Reverted the next day");
    expect(mocked.setTaskOutcome).toHaveBeenCalledWith(1, "not_adopted", "Reverted the next day");
  });

  it("completes an active task as shipped by another task from the Conclude form", async () => {
    const batch = task(1, 1, "Add login", { status: "done", resolution: "completed" });
    const planned = task(3, 1, "Add logout");
    const extra = task(2, 1, "Fix typo", {
      status: "in_progress",
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [batch, extra, planned] });
    await renderWorkspace();

    await chooseAction(2, "Conclude #2 without completing");
    fireEvent.click(screen.getByRole("button", { name: "Complete #2 as shipped by another task" }));
    const shipper = screen.getByRole("combobox", { name: "Task that shipped #2" });
    // Only work that shipped can be named.
    expect(within(openOptions(shipper)).queryByRole("option", { name: "#3 Add logout" })).not.toBeInTheDocument();

    const done: Task = {
      ...extra,
      status: "done",
      resolution: "completed",
      completionNote: "Fixed in #1",
      refs: ["task:1"],
    };
    mocked.concludeTask.mockResolvedValue({ status: "ok", data: done });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [batch, done, planned] });
    chooseOption(shipper, "#1 Add login");
    fireEvent.change(screen.getByRole("textbox", { name: "Shipped note of #2" }), { target: { value: "Fixed in #1" } });
    fireEvent.click(screen.getByRole("button", { name: "Complete as shipped" }));

    fireEvent.click(await within(await taskList()).findByRole("button", { name: "Done 2" }));
    expect(mocked.concludeTask).toHaveBeenCalledWith(2, "Fixed in #1", "shipped_with", 1);
    const details = await openDetails("Fix typo");
    expect(await within(details).findByLabelText("Technical details of #2")).toHaveTextContent("task:1");
  });

  it("waits to resume a task in progress that got a prerequisite", async () => {
    const fix = task(1, 1, "Fix login");
    const started = task(2, 1, "Verify login", {
      status: "in_progress",
      milestones: { ...task(2, 1, "").milestones, plannedAt: 1760000000, startedAt: 1760100000 },
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [fix, started] });
    mocked.addDependency.mockResolvedValue({ status: "ok", data: "confirm_pause" });
    await renderWorkspace();

    const details = await openDetails("Verify login");
    const add = within(details).getByRole("combobox", { name: "Add dependency to #2" });
    chooseOption(add, "#1 Fix login");
    const confirmation = await screen.findByRole("group", { name: "Confirm prerequisite of #2" });
    mocked.addDependency.mockResolvedValue({ status: "ok", data: "added" });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [fix, { ...started, status: "planned", dependsOn: [1] }],
    });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Pause and add" }));

    expect(await within(details).findByRole("note", { name: "Waiting prerequisites of #2" })).toHaveTextContent(
      "Waiting on #1",
    );
    expect(mocked.addDependency).toHaveBeenCalledWith(2, 1, true);
    expect(isDisabled(within(details).getByRole("button", { name: "Resume #2" }))).toBe(true);
    expect(within(row("Verify login")).getByRole("note", { name: "Waiting prerequisites of #2" })).toBeInTheDocument();
  });

  it("shows which prerequisites a planned task waits on", async () => {
    const done = task(1, 1, "Add storage", { status: "done", resolution: "merged" });
    const open = task(2, 1, "Add login");
    const blocked = task(3, 1, "Verify login", { dependsOn: [1, 2] });
    const ready = task(4, 1, "Add logout", { dependsOn: [1] });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [done, open, blocked, ready] });
    await renderWorkspace();

    const note = await screen.findByRole("note", { name: "Waiting prerequisites of #3" });
    expect(note).toHaveTextContent(/^Waiting on #2$/);
    expect(note).toHaveClass("text-muted-foreground");
    expect(isDisabled(screen.getByRole("button", { name: "Start #3" }))).toBe(true);
    expect(screen.queryByRole("note", { name: "Waiting prerequisites of #4" })).not.toBeInTheDocument();
  });

  it("marks a task whose agent reported a blocker in the list and shows every note in the task details", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15));
    const plannedAt = new Date(2026, 5, 1).getTime() / 1000;
    const noted = task(1, 1, "Add login", {
      status: "in_progress",
      milestones: { ...task(0, 1, "").milestones, plannedAt, startedAt: plannedAt + 3600 },
      timeline: [
        { status: "in_progress", at: plannedAt + 3600, reopened: false, reason: null },
        { status: "planned", at: plannedAt + 5400, reopened: false, reason: "Waiting for the provider" },
        { status: "in_progress", at: plannedAt + 6000, reopened: false, reason: null },
      ],
      notes: [
        // The Timeline field shows this pause's reason, so the notes leave it out.
        { kind: "progress", body: "Paused: Waiting for the provider", at: plannedAt + 5400 },
        { kind: "progress", body: "Chose **PKCE** over the implicit flow", at: plannedAt + 7200 },
        { kind: "blocker", body: "Need a test account for the provider", at: plannedAt + 10800 },
      ],
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [noted, task(2, 1, "Add logout")] });
    await renderWorkspace();

    const tasks = await taskList();
    expect(within(tasks).getByRole("note", { name: "Blocker on #1: Need a test account for the provider" })).toBeInTheDocument();
    expect(within(row("Add logout")).queryByText("Blocker")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    const timeline = await screen.findByRole("region", { name: "Task timeline" });
    const bars = timeline.querySelector(".react-flow__nodes") as HTMLElement;
    fireEvent.click((await within(bars).findByText("Add login")).closest(".react-flow__node") as HTMLElement);
    const details = await within(timeline).findByRole("complementary", { name: "Task details" });
    // The open blocker stands above, never in the fold.
    const blockers = await within(details).findByRole("list", { name: "Open blockers of #1" });
    expect(blockers).toHaveTextContent("Need a test account for the provider");
    expect(blockers.closest("details")).toBeNull();
    const notes = within(details).getByRole("list", { name: "Notes of #1" });
    const items = within(notes).getAllByRole("listitem");
    expect(items.map((item) => item.querySelector("[data-note-kind]")?.textContent)).toEqual(["Progress"]);
    expect(await within(items[0]).findByText("PKCE")).toBeInTheDocument();
    expect(within(notes).queryByText("Paused: Waiting for the provider")).not.toBeInTheDocument();
  });

  it("asks before a prerequisite pauses a started task, whatever its agent does", async () => {
    const fix = task(1, 1, "Fix login");
    const started = task(2, 1, "Verify login", {
      status: "in_progress",
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [fix, started] });
    // The server decides that the prerequisite pauses the task and asks for confirmation.
    mocked.addDependency.mockResolvedValue({ status: "ok", data: "confirm_pause" });
    await renderWorkspace();
    const details = await openDetails("Verify login");
    const add = () => within(details).getByRole("combobox", { name: "Add dependency to #2" });
    const linked = within(details).getByRole("group", { name: "Linked tasks of #2" });
    // The pause is said before the pick, not only in a tooltip.
    expect(
      within(within(linked).getByRole("region", { name: "Must finish first" })).getByText(
        "This task is in progress: adding a prerequisite that is not done pauses it",
      ),
    ).toHaveClass("text-muted-foreground");

    chooseOption(add(), "#1 Fix login");
    const confirmation = await within(linked).findByRole("group", { name: "Confirm prerequisite of #2" });
    expect(confirmation).toHaveTextContent("Adding #1 as a prerequisite pauses #2");
    // The question takes the place of the prerequisites; the rest of the section stays.
    expect(within(linked).queryByRole("region", { name: "Must finish first" })).not.toBeInTheDocument();
    expect(within(linked).getByRole("combobox", { name: "Add related task to #2" })).toBeInTheDocument();
    expect(mocked.addDependency).toHaveBeenCalledWith(2, 1, false);
    fireEvent.click(within(confirmation).getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("group", { name: "Confirm prerequisite of #2" })).not.toBeInTheDocument();
    expect(mocked.addDependency).not.toHaveBeenCalledWith(2, 1, true);

    chooseOption(add(), "#1 Fix login");
    const again = await screen.findByRole("group", { name: "Confirm prerequisite of #2" });
    mocked.addDependency.mockResolvedValue({ status: "ok", data: "added" });
    fireEvent.click(within(again).getByRole("button", { name: "Pause and add" }));
    await waitFor(() => expect(mocked.addDependency).toHaveBeenCalledWith(2, 1, true));
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Confirm prerequisite of #2" })).not.toBeInTheDocument(),
    );
  });

  it("makes a started task wait until a time, moves the time, and ends the wait", async () => {
    const started = task(1, 1, "Add login", {
      status: "in_progress",
      milestones: { ...task(1, 1, "").milestones, plannedAt: 1760000000, startedAt: 1760100000 },
    });
    const until = new Date(2030, 0, 2, 9, 30).getTime() / 1000;
    const waiting: Task = {
      ...started,
      status: "planned",
      milestones: { ...started.milestones, pausedAt: 1760200000 },
      wait: { until, status: "in_progress" },
    };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [started] });
    mocked.waitTask.mockResolvedValue({ status: "ok", data: waiting });
    mocked.endWait.mockResolvedValue({ status: "ok", data: started });
    await renderWorkspace();

    fireEvent.click(await screen.findByRole("button", { name: "More actions for #1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Wait #1" }));
    const form = await screen.findByRole("form", { name: "Wait #1" });
    fireEvent.change(within(form).getByLabelText("Wait #1 until"), { target: { value: "2030-01-02T09:30" } });
    fireEvent.change(within(form).getByLabelText("Reason #1 waits"), { target: { value: " Vendor reply " } });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [waiting] });
    fireEvent.click(within(form).getByRole("button", { name: "Wait" }));
    await waitFor(() => expect(mocked.waitTask).toHaveBeenCalledWith(1, until, "Vendor reply"));
    expect(await screen.findByRole("note", { name: "Wait of #1" })).toHaveTextContent(
      `Waiting until ${formatFull(until)}, then in progress`,
    );

    // A waiting task opens the form with its time, to move it.
    fireEvent.click(screen.getByRole("button", { name: "More actions for #1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change wait of #1" }));
    const change = await screen.findByRole("form", { name: "Wait #1" });
    expect(within(change).getByLabelText("Wait #1 until")).toHaveValue("2030-01-02T09:30");
    fireEvent.click(within(change).getByRole("button", { name: "Back" }));

    fireEvent.click(screen.getByRole("button", { name: "More actions for #1" }));
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [started] });
    fireEvent.click(await screen.findByRole("menuitem", { name: "End wait of #1" }));
    await waitFor(() => expect(mocked.endWait).toHaveBeenCalledWith(1));
    await waitFor(() => expect(screen.queryByRole("note", { name: "Wait of #1" })).not.toBeInTheDocument());
  });

  it("pauses a started task, then resumes or deletes it", async () => {
    const started = task(1, 1, "Add login", {
      status: "in_progress",
      milestones: { ...task(1, 1, "").milestones, plannedAt: 1760000000, startedAt: 1760100000 },
    });
    const paused: Task = {
      ...started,
      status: "planned",
      milestones: { ...started.milestones, pausedAt: 1760200000 },
    };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [started] });
    mocked.pauseTask.mockResolvedValue({ status: "ok", data: paused });
    mocked.deleteTask.mockResolvedValue({ status: "ok", data: null });
    await renderWorkspace();

    fireEvent.click(await screen.findByRole("button", { name: "More actions for #1" }));
    const pause = await screen.findByRole("menuitem", { name: "Pause #1" });
    expect(screen.queryByRole("menuitem", { name: "Delete #1" })).not.toBeInTheDocument();
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [paused] });
    fireEvent.click(pause);

    expect(isDisabled(await screen.findByRole("button", { name: "Resume #1" }))).toBe(false);
    expect(mocked.pauseTask).toHaveBeenCalledWith(1);
    expect(within(row("Add login")).getByText("Paused")).toBeInTheDocument();
    expect(row("Add login")).toHaveTextContent(`Paused ${formatWhen(1760200000)}`);

    // Secondary actions sit in the More menu, Delete last and in the destructive style.
    fireEvent.click(screen.getByRole("button", { name: "More actions for #1" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.getAttribute("aria-label"))).toEqual([
      "Show details of #1",
      "Edit #1",
      "Conclude #1 without completing",
      "Wait #1",
      "Delete #1",
    ]);
    expect(items.at(-1)).toHaveAttribute("data-variant", "destructive");
    fireEvent.click(items.at(-1) as HTMLElement);
    expect(mocked.deleteTask).not.toHaveBeenCalled();
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete #1" }));

    expect(await screen.findByText("No tasks in this workspace yet.")).toBeInTheDocument();
    expect(mocked.deleteTask).toHaveBeenCalledWith(1);
  });
});
