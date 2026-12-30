import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactFlowProps } from "@xyflow/react";
import { useState } from "react";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { TaskList, type ShownTask, type TaskDraft } from "@/components/task-list";
import { commands, type Task, type TaskId, type TaskListFilter, type Workspace } from "@/lib/bindings";
import { apiRequest } from "@/web/session";
import * as connection from "@/web/connection";
import { useDoriConnected } from "@/components/dori-config-panel";
import { queryKeys } from "@/lib/queries";

vi.mock("@/lib/bindings", () => ({
  commands: {
    listWorkspaces: vi.fn(),
    listTasks: vi.fn(),
    searchTasks: vi.fn(),
    listTaskRelations: vi.fn(),
    createTask: vi.fn(),
    startTask: vi.fn(),
    updateWorkspace: vi.fn(),
    deleteDoneTasks: vi.fn(),
    listTaskAttachments: vi.fn(),
    listTaskDocuments: vi.fn(),
    getTaskDocument: vi.fn(),
    removeTaskAttachment: vi.fn(),
  },
}));

vi.mock("@/web/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/session")>()),
  apiRequest: vi.fn(),
}));

vi.mock("@/components/dori-config-panel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/dori-config-panel")>()),
  useDoriConnected: vi.fn(),
}));

// jsdom cannot lay out the React Flow canvas, so the timeline's stands in empty, and a test pans it
// through the props it was given, the way a drag on the canvas would.
let flow: ReactFlowProps;
vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  ReactFlow: (props: ReactFlowProps) => {
    flow = props;
    return null;
  },
}));

const mocked = vi.mocked(commands);

const app: Workspace = {
  id: 1,
  name: "app",
  description: "The **web** app",
  repository: "acme/app",
  machine: null,
  archivedAt: null,
};

function ok<T>(data: T) {
  return { status: "ok" as const, data };
}

function task(id: number, workspace: Workspace, title: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    workspaceId: workspace.id,
    taskType: "feat",
    title,
    description: "",
    status: "planned",
    resolution: null,
    dependsOn: [],
    estimate: null,
    dueDate: null,
    labels: [],
    refs: [],
    completionNote: null,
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
    notes: [],
    criteria: [],
    wait: null,
    autopilot: false,
    autopilotAt: null,
    resumeRequestedAt: null,
    ...overrides,
  };
}

const newDraft: TaskDraft = {
  taskType: "feat",
  title: "",
  description: "",
  criteria: [],
  autopilot: false,
  estimate: "",
  estimateUnit: "hours",
  dueDate: "",
  labels: "",
};

/**
 * What `listTasks` returns of `tasks` for `filter`, narrowed by ID, workspace and status as on the
 * server, and paged like it: below `before`, at most `limit` of them, the newest first.
 */
function listed(tasks: Task[], filter: TaskListFilter | null): Task[] {
  const found = tasks.filter(
    (task) =>
      (filter?.ids == null || filter.ids.includes(task.id)) &&
      (filter?.workspaceId == null || task.workspaceId === filter.workspaceId) &&
      (!filter?.statuses?.length || filter.statuses.includes(task.status)) &&
      (filter?.before == null || task.id < filter.before) &&
      (filter?.completedSince == null ||
        (task.status === "done" && (task.milestones.completedAt ?? -Infinity) >= filter.completedSince)),
  );
  return filter?.limit == null ? found : found.sort((a, b) => b.id - a.id).slice(0, filter.limit);
}

/** Renders the tasks of `workspace`, with its new task form. */
function renderTasks(workspace: Workspace, tasks: Task[]) {
  mocked.listWorkspaces.mockResolvedValue(ok([workspace]));
  mocked.listTasks.mockImplementation(async (filter) => ok(listed(tasks, filter)));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Page() {
    const [draft, setDraft] = useState(newDraft);
    const [selected, setSelected] = useState<TaskId | null>(null);
    return (
      <TaskList
        workspace={workspace}
        selectedTask={selected}
        onSelectTask={setSelected}
        timelineScale="week"
        onTimelineScaleChange={() => {}}
        draft={draft}
        onDraftChange={setDraft}
      />
    );
  }
  render(
    <QueryClientProvider client={queryClient}>
      <Page />
    </QueryClientProvider>,
  );
  return queryClient;
}

beforeAll(() => {
  // jsdom has no modal dialogs; Astryx Dialog opens its <dialog> with showModal.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

// The details sheet and the Markdown renderer are lazy-loaded; transform them once here so no test
// pays for that within its timeout.
beforeAll(async () => {
  await import("@/components/task-details");
  await import("@/components/markdown");
});

async function openDetails(title: string) {
  fireEvent.click(await screen.findByRole("button", { name: title }));
  return screen.findByRole("complementary", { name: "Task details" });
}

async function openMenu(id: number, scope: HTMLElement = document.body) {
  fireEvent.click(await within(scope).findByRole("button", { name: `More actions for #${id}` }));
  return screen.findByRole("menu", { name: `More actions for #${id}` });
}

describe("TaskList of a workspace", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    mocked.listTaskRelations.mockResolvedValue(ok([]));
    mocked.listTaskDocuments.mockResolvedValue(ok([]));
    vi.mocked(useDoriConnected).mockReturnValue(false);
  });

  it("enables Start when a prerequisite finishes without changing the dependent task", async () => {
    const prerequisite = task(1, app, "Draft outline", { status: "in_progress" });
    const dependent = task(2, app, "Publish outline", { dependsOn: [1] });
    const tasks = [prerequisite, dependent];
    const queryClient = renderTasks(app, tasks);

    expect(await screen.findByRole("button", { name: "Start #2" })).toHaveAttribute("aria-disabled", "true");
    tasks[0] = { ...prerequisite, status: "done", resolution: "completed" };
    await act(() => queryClient.invalidateQueries({ queryKey: queryKeys.tasks }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Start #2" })).not.toHaveAttribute("aria-disabled", "true"));
  });

  it("shows a message of the app instead of the error of a reply it could not read", async () => {
    // Both requests of the first page get a reply that holds no list.
    mocked.listTasks.mockResolvedValueOnce(ok(null as unknown as Task[])).mockResolvedValueOnce(ok(null as unknown as Task[]));
    renderTasks(app, []);

    const alert = await screen.findByText(/^Failed to load tasks:/);
    expect(alert).toHaveTextContent("Failed to load tasks: Something went wrong in the app.");
    expect(alert).not.toHaveTextContent("iterable");
  });

  it("starts a ready task in a lane whose agent waits for the owner", async () => {
    vi.mocked(apiRequest).mockResolvedValue(
      Response.json({ outcome: "started", task: task(3, app, "Write outline", { status: "in_progress" }), laneKey: "wm-3-0a1b2c3d4e" }),
    );
    renderTasks(app, [task(3, app, "Write outline")]);

    const start = await screen.findByRole("button", { name: "Start #3" });
    expect(start).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(start);
    await waitFor(() =>
      expect(apiRequest).toHaveBeenCalledWith("/api/tasks/3/manual-start", expect.objectContaining({ method: "POST" })),
    );
    expect(mocked.startTask).not.toHaveBeenCalled();
  });

  it("announces when the tasks finish loading and how many a search leaves in one live region", async () => {
    renderTasks(app, [task(3, app, "Write outline"), task(4, app, "Draft summary")]);

    const status = screen.getByText("Loading tasks...");
    expect(status).toHaveAttribute("role", "status");
    await waitFor(() => expect(status).toHaveTextContent("Showing 2 tasks."));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), { target: { value: "outline" } });
    await waitFor(() => expect(status).toHaveTextContent("Showing 1 of 2 tasks."));
  });

  it("orders the tasks filtered to Ready by what finishing each frees, and names it on the row", async () => {
    renderTasks(app, [
      task(3, app, "Write outline"),
      task(4, app, "Draft summary"),
      task(5, app, "Book venue"),
      task(6, app, "Order snacks"),
      task(7, app, "Review outline", { dependsOn: [3] }),
      task(8, app, "Edit summary", { dependsOn: [4] }),
      task(9, app, "Publish summary", { dependsOn: [8] }),
      task(10, app, "Send invitations", { dependsOn: [5], dueDate: "2026-12-24" }),
    ]);

    fireEvent.click(await screen.findByRole("button", { name: "Ready" }));

    const rows = within(screen.getByRole("list", { name: "Task list" })).getAllByRole("listitem");
    expect(rows.map((row) => row.dataset.taskRow)).toEqual(["5", "4", "3", "6"]);
    expect(
      within(rows[0]).getByRole("note", { name: "#5 unblocks 1 waiting task; #10 is due first, on 2026-12-24" }),
    ).toHaveTextContent("Unblocks 1 → #10 (due 2026-12-24)");
    expect(within(rows[1]).getByRole("note", { name: "#4 unblocks 2 waiting tasks" })).toHaveTextContent("Unblocks 2");
    expect(within(rows[3]).queryByRole("note")).toBeNull();
  });

  it("orders the tasks filtered to Done by when each was completed, also one completed lately beyond the loaded pages", async () => {
    const now = Math.floor(Date.now() / 1000);
    const done = (id: number, completedAt: number) =>
      task(id, app, `Finished ${id}`, {
        status: "done",
        resolution: "completed",
        milestones: { ...task(id, app, "").milestones, completedAt },
      });
    // A page holds the 100 newest finished tasks by ID, so #1, completed last, is on a page not loaded yet.
    const old = Array.from({ length: 100 }, (_, index) => done(index + 2, now - 30 * 86400 + index));
    renderTasks(app, [done(1, now - 60), ...old, task(200, app, "Write outline")]);

    fireEvent.click(await screen.findByRole("button", { name: "Done" }));

    await waitFor(() =>
      expect(within(screen.getByRole("list", { name: "Task list" })).getAllByRole("listitem")[0].dataset.taskRow).toBe("1"),
    );
    const rows = within(screen.getByRole("list", { name: "Task list" })).getAllByRole("listitem");
    expect(rows.slice(0, 4).map((row) => row.dataset.taskRow)).toEqual(["1", "101", "100", "99"]);
    expect(rows).toHaveLength(101);
    expect(screen.getByText("Most recently completed first")).toBeInTheDocument();
  });

  it("shows only the Ready, In progress and Done status chips until More is pressed", async () => {
    renderTasks(app, [task(3, app, "Write outline")]);

    const group = await screen.findByRole("group", { name: "Status filter" });
    const hidden = ["Blocked", "Scheduled", "Paused", "Awaiting completion", "Not adopted"];
    for (const name of ["Ready", "In progress", "Done", "More"]) {
      expect(within(group).getByRole("button", { name })).toBeInTheDocument();
    }
    for (const name of hidden) expect(within(group).queryByRole("button", { name })).toBeNull();

    const more = within(group).getByRole("button", { name: "More" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    for (const name of [...hidden, "Fewer"]) {
      expect(within(group).getByRole("button", { name })).toBeInTheDocument();
    }

    fireEvent.click(more);
    for (const name of hidden) expect(within(group).queryByRole("button", { name })).toBeNull();
  });

  it("keeps a selected status chip visible while the other statuses are collapsed", async () => {
    renderTasks(app, [task(3, app, "Write outline")]);

    const group = await screen.findByRole("group", { name: "Status filter" });
    const more = within(group).getByRole("button", { name: "More" });
    fireEvent.click(more);
    fireEvent.click(within(group).getByRole("button", { name: "Paused" }));
    fireEvent.click(more);

    expect(within(group).getByRole("button", { name: "Paused" })).toHaveAttribute("aria-pressed", "true");
    expect(within(group).queryByRole("button", { name: "Blocked" })).toBeNull();
  });

  it("shows the workspace repository as a link and saves edits to its details", async () => {
    mocked.updateWorkspace.mockResolvedValue(ok({ ...app, repository: null }));
    renderTasks(app, []);

    expect(screen.getByRole("link", { name: "Repository" })).toHaveAttribute("href", "https://github.com/acme/app");
    fireEvent.click(screen.getByRole("button", { name: "Edit workspace" }));
    const form = screen.getByRole("form", { name: "Workspace details" });
    fireEvent.change(within(form).getByLabelText(/^Repository/), { target: { value: " " } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(mocked.updateWorkspace).toHaveBeenCalledWith({ ...app, description: "The **web** app", repository: null }),
    );
  });

  it("offers to set a missing workspace repository and saves it", async () => {
    const bare = { ...app, repository: null };
    mocked.updateWorkspace.mockResolvedValue(ok(app));
    renderTasks(bare, []);

    fireEvent.click(screen.getByRole("button", { name: "Set repository" }));
    const form = screen.getByRole("form", { name: "Workspace details" });
    const field = within(form).getByLabelText(/^Repository/);
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: " acme/app " } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(mocked.updateWorkspace).toHaveBeenCalledWith({ ...bare, repository: "acme/app" }));
  });

  it("offers a new task a plain checklist with an automatic check on the side", async () => {
    mocked.createTask.mockResolvedValue(ok(task(9, app, "Write docs")));
    renderTasks(app, []);

    const form = await screen.findByRole("form", { name: "New task" });
    fireEvent.focusIn(within(form).getByLabelText("Task title"));
    fireEvent.change(within(form).getByLabelText("Task title"), { target: { value: "Write docs" } });
    fireEvent.click(within(form).getByRole("button", { name: "More options" }));
    expect(within(form).queryByRole("checkbox", { name: "Done when merged" })).not.toBeInTheDocument();
    expect(within(form).queryByLabelText("Issue number")).not.toBeInTheDocument();
    fireEvent.click(within(form).getByRole("button", { name: "Add criterion" }));
    expect(within(form).queryByRole("combobox", { name: /^Criterion 1 kind/ })).not.toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Add automatic check" })).toBeInTheDocument();
    fireEvent.change(within(form).getByLabelText("Criterion 1 text"), { target: { value: "Docs reviewed" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add task" }));

    await waitFor(() =>
      expect(mocked.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Write docs",
          criteria: [{ text: "Docs reviewed", kind: "manual", target: null }],
        }),
      ),
    );
  });

  it("offers an edited task a plain checklist with an automatic check on the side", async () => {
    renderTasks(app, [task(5, app, "Write docs")]);

    await openMenu(5);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit #5" }));
    const form = await screen.findByRole("form", { name: "Edit task #5" });
    expect(within(form).queryByRole("checkbox", { name: "Done when merged, #5" })).not.toBeInTheDocument();
    fireEvent.click(within(form).getByRole("button", { name: "Add criterion to #5" }));
    expect(within(form).queryByRole("combobox", { name: /^Criterion 1 kind/ })).not.toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Add automatic check to #5" })).toBeInTheDocument();
  });

  it("shows a started task's lifecycle actions and its references, without execution details", async () => {
    renderTasks(app, [
      task(4, app, "Draft chapter", { status: "in_progress", refs: ["lane:draft", "pr:https://github.com/acme/app/pull/7"] }),
    ]);

    const details = await openDetails("Draft chapter");
    expect(within(details).getByRole("button", { name: "Complete #4" })).toBeInTheDocument();
    expect(within(details).getByRole("button", { name: "Pause #4" })).toBeInTheDocument();
    expect(within(details).queryByRole("button", { name: "Conclude #4 without completing" })).not.toBeInTheDocument();
    for (const name of ["Open pull request for #4", "Open #4 in herdr", "Restore worktree of #4", "Refresh commits of #4"]) {
      expect(within(details).queryByRole("button", { name })).not.toBeInTheDocument();
    }
    for (const name of ["Branch", "Worktree", "Pull request", "Runs", "Git activity"]) {
      expect(within(details).queryByRole("region", { name })).not.toBeInTheDocument();
    }
    const refs = await within(details).findByRole("list", { name: "Links of #4" });
    expect(within(refs).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["PR#7"]);
    // Loaded in a part of its own, which may show after the links.
    expect(await within(details).findByLabelText("Technical details of #4")).toHaveTextContent("Lanedraft");
    const pullRequest = within(refs).getByRole("link", { name: "Pull request #7" });
    expect(pullRequest).toHaveTextContent("#7");
    expect(pullRequest).toHaveAttribute("href", "https://github.com/acme/app/pull/7");
    expect(pullRequest).toHaveAttribute("title", "https://github.com/acme/app/pull/7");
    const menu = await openMenu(4, details);
    expect(within(menu).getByRole("menuitem", { name: "Conclude #4 without completing" })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Pause #4" })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Link issue to #4" })).not.toBeInTheDocument();
  });

  it("lists the files attached to a task and removes one only once confirmed", async () => {
    const report = { id: 7, name: "report.md", contentType: "text/markdown", size: 2048 };
    const data = { id: 8, name: "data.json", contentType: "application/json", size: 10 };
    // What the app saved to draw a closed lane's workflow is no file of the owner's.
    const workflow = { id: 9, name: "lane-dag-app-4.json", contentType: "application/json", size: 90 };
    mocked.listTaskAttachments
      .mockResolvedValueOnce(ok([report, data, workflow]))
      .mockResolvedValue(ok([report, workflow]));
    mocked.removeTaskAttachment.mockResolvedValue(ok(null));
    renderTasks(app, [task(4, app, "Draft chapter", { status: "in_progress" })]);

    const details = await openDetails("Draft chapter");
    const files = await within(details).findByRole("list", { name: "Files of #4" });
    expect(within(files).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["report.md2.0 KB", "data.json10 B"]);
    expect(within(details).getByRole("region", { name: "Files (2)" })).toBeInTheDocument();
    expect(mocked.listTaskAttachments).toHaveBeenCalledWith(4);
    fireEvent.click(within(files).getByRole("button", { name: "Remove data.json" }));
    expect(mocked.removeTaskAttachment).not.toHaveBeenCalled();
    fireEvent.click(within(files).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(mocked.removeTaskAttachment).toHaveBeenCalledWith(4, 8));
    await waitFor(() => expect(within(files).queryByText("data.json")).not.toBeInTheDocument());
  });

  it("shows a task's images as previews, each with a menu that removes it once confirmed", async () => {
    // jsdom has no object URLs.
    URL.createObjectURL = () => "blob:shot";
    onTestFinished(() => void Reflect.deleteProperty(URL, "createObjectURL"));
    const shot = { id: 8, name: "shot.png", contentType: "image/png", size: 10 };
    mocked.listTaskAttachments.mockResolvedValueOnce(ok([shot])).mockResolvedValue(ok([]));
    mocked.removeTaskAttachment.mockResolvedValue(ok(null));
    vi.mocked(apiRequest).mockImplementation(async () => new Response("png"));
    renderTasks(app, [task(4, app, "Draft chapter", { status: "in_progress" })]);

    const details = await openDetails("Draft chapter");
    const images = await within(details).findByRole("list", { name: "Images of #4" });
    expect(await within(images).findByRole("button", { name: "shot.png" })).toHaveAttribute("src", "blob:shot");
    expect(within(details).queryByRole("list", { name: "Files of #4" })).not.toBeInTheDocument();
    fireEvent.click(within(images).getByRole("button", { name: "Actions for shot.png" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove shot.png" }));
    expect(mocked.removeTaskAttachment).not.toHaveBeenCalled();
    fireEvent.click(await within(images).findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(mocked.removeTaskAttachment).toHaveBeenCalledWith(4, 8));
    await waitFor(() => expect(images).not.toBeInTheDocument());
  });

  it("leaves a report stored as a document out of the files and their count", async () => {
    const file = (id: number, name: string) => ({ id, name, contentType: "text/markdown", size: 10 });
    mocked.listTaskAttachments
      .mockResolvedValueOnce(ok([{ ...file(7, "report.md"), storedAsDocument: true }, file(8, "report.md"), file(9, "notes.md")]))
      .mockResolvedValue(ok([{ ...file(7, "report.md"), storedAsDocument: true }]));
    mocked.removeTaskAttachment.mockResolvedValue(ok(null));
    renderTasks(app, [task(4, app, "Draft chapter", { status: "in_progress" })]);

    const details = await openDetails("Draft chapter");
    const files = await within(details).findByRole("list", { name: "Files of #4" });
    expect(within(files).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["report.md10 B", "notes.md10 B"]);
    expect(within(details).getByRole("region", { name: "Files (2)" })).toBeInTheDocument();

    fireEvent.click(within(files).getByRole("button", { name: "Remove report.md" }));
    fireEvent.click(within(files).getByRole("button", { name: "Remove" }));
    expect(await within(details).findByRole("region", { name: "Files" })).toBeInTheDocument();
    expect(mocked.removeTaskAttachment).toHaveBeenCalledWith(4, 8);
    expect(within(details).queryByRole("list", { name: "Files of #4" })).not.toBeInTheDocument();
  });

  it("opens a Markdown file of a task in the viewer, which Escape closes without the details", async () => {
    mocked.listTaskAttachments.mockResolvedValue(ok([{ id: 7, name: "report.md", contentType: "text/markdown", size: 2048 }]));
    vi.mocked(apiRequest).mockImplementation(async () => new Response("| Check | Result |\n| --- | --- |\n| Typecheck | Passed |"));
    renderTasks(app, [task(4, app, "Draft chapter", { status: "in_progress" })]);

    const details = await openDetails("Draft chapter");
    const files = await within(details).findByRole("list", { name: "Files of #4" });
    expect(within(files).getByRole("button", { name: "Download report.md" })).toBeInTheDocument();
    fireEvent.click(within(files).getByRole("button", { name: "report.md" }));
    const viewer = await screen.findByRole("dialog", { name: "report.md" });
    expect(await within(viewer).findByRole("cell", { name: "Passed" })).toBeInTheDocument();
    expect(apiRequest).toHaveBeenCalledWith("/api/chat/attachments/7");

    fireEvent.keyDown(viewer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "report.md" })).not.toBeInTheDocument());
    expect(screen.getByRole("complementary", { name: "Task details" })).toBeInTheDocument();
  });

  it("downloads a task's PDF under its name where the browser shows no PDFs, without a blank tab", async () => {
    // As a phone's Chrome, which would download a PDF opened in a tab under a random name.
    Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: false });
    onTestFinished(() => void Reflect.deleteProperty(navigator, "pdfViewerEnabled"));
    // jsdom has no object URLs.
    URL.createObjectURL = () => `blob:${crypto.randomUUID()}`;
    onTestFinished(() => void Reflect.deleteProperty(URL, "createObjectURL"));
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    onTestFinished(() => click.mockRestore());
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    onTestFinished(() => opened.mockRestore());
    mocked.listTaskAttachments.mockResolvedValue(ok([{ id: 9, name: "report.pdf", contentType: "application/pdf", size: 397 }]));
    vi.mocked(apiRequest).mockImplementation(async () => new Response("%PDF-1.4"));
    renderTasks(app, [task(4, app, "Draft chapter", { status: "in_progress" })]);

    const details = await openDetails("Draft chapter");
    const files = await within(details).findByRole("list", { name: "Files of #4" });
    fireEvent.click(within(files).getByRole("button", { name: "report.pdf" }));

    await waitFor(() => expect(saved).toEqual(["report.pdf"]));
    expect(opened).not.toHaveBeenCalled();
  });

  it("deletes the done tasks of the workspace only once confirmed", async () => {
    mocked.deleteDoneTasks.mockResolvedValue(ok(2));
    renderTasks(app, [
      task(3, app, "Write outline", { status: "done" }),
      task(4, app, "Draft summary", { status: "done" }),
      task(5, app, "Plan launch"),
    ]);

    fireEvent.click(await screen.findByRole("button", { name: "Delete done" }));
    const confirmation = await screen.findByRole("group", { name: "Delete 2 done tasks?" });
    expect(confirmation).toHaveTextContent(
      "Delete 2 done tasks? They move to Settings > Trash with their history, where they can be restored.",
    );
    const back = within(confirmation).getByRole("button", { name: "Back" });
    expect(back).toHaveFocus();
    fireEvent.keyDown(back, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Delete 2 done tasks?" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete done" })).toHaveFocus();
    expect(mocked.deleteDoneTasks).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete done" }));
    const confirm = await screen.findByRole("button", { name: "Confirm delete" });
    // Astryx buttons are disabled through aria-disabled.
    await waitFor(() => expect(confirm).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(confirm);
    await waitFor(() => expect(mocked.deleteDoneTasks).toHaveBeenCalledWith(app.id));
  });

  it("names every done task of the workspace in the confirmation, also those a search hides", async () => {
    renderTasks(app, [task(3, app, "Write outline", { status: "done" }), task(4, app, "Draft summary", { status: "done" })]);

    fireEvent.change(await screen.findByRole("searchbox", { name: "Search tasks" }), { target: { value: "outline" } });
    await screen.findByRole("button", { name: "Done 1" });
    fireEvent.click(screen.getByRole("button", { name: "Delete done" }));
    expect(await screen.findByRole("group", { name: "Delete 2 done tasks?" })).toBeInTheDocument();
  });

  it("loads one page of older done tasks per move down to the bottom of the list, and only the newest page once Done is folded", async () => {
    // Where the bottom of the list is on screen: far below it at first.
    let rect = { top: 5000, bottom: 5032 };
    const measured = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => rect as DOMRect);
    // How far the page is scrolled; jsdom lays nothing out, so the page is always at its end.
    let scrollTop = 500;
    const page = document.documentElement;
    Object.defineProperty(page, "scrollTop", { configurable: true, get: () => scrollTop });
    const scrollTo = (top: number) => {
      scrollTop = top;
      fireEvent.scroll(page);
    };
    const done = Array.from({ length: 250 }, (_, index) => task(index + 1, app, `Finished ${index + 1}`, { status: "done" }));
    renderTasks(app, [...done, task(300, app, "Plan launch")]);
    const olderPages = () => mocked.listTasks.mock.calls.filter(([filter]) => filter?.before != null).length;

    fireEvent.click(await screen.findByRole("button", { name: "Done 100" }));
    const list = screen.getByRole("list", { name: "Task list" });
    // The loader sits below the list.
    const loader = list.parentElement!.querySelector(":scope > div > span[role=status]")!;
    expect(list.compareDocumentPosition(loader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.wheel(document, { deltaY: 100 });
    scrollTo(600);
    expect(olderPages()).toBe(0);

    rect = { top: 600, bottom: 632 };
    fireEvent.wheel(document, { deltaY: -100 });
    scrollTo(550);
    expect(olderPages()).toBe(0);
    scrollTo(560);
    await screen.findByRole("button", { name: "Done 200" });
    expect(olderPages()).toBe(1);

    fireEvent.wheel(document, { deltaY: 100 });
    await screen.findByRole("button", { name: "Done 250" });
    expect(olderPages()).toBe(2);

    fireEvent.click(screen.getByRole("button", { name: "Done 250" }));
    fireEvent.click(await screen.findByRole("button", { name: "Done 100" }));
    expect(olderPages()).toBe(2);
    delete (page as { scrollTop?: number }).scrollTop;
    measured.mockRestore();
  });

  it("shows the older tasks loading indicator only while another page is loading", async () => {
    const done = Array.from({ length: 100 }, (_, index) => task(index + 1, app, `Finished ${index + 1}`, { status: "done" }));
    // One more than a page, so another page follows the one that comes in.
    const older = Array.from({ length: 101 }, (_, index) => task(index - 100, app, `Finished ${index - 100}`, { status: "done" }));
    const all = [...older, ...done];
    let resolveOlder!: (result: ReturnType<typeof ok<Task[]>>) => void;
    let rect = { top: 5000, bottom: 5032 };
    const measured = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => rect as DOMRect);
    renderTasks(app, all);

    fireEvent.click(await screen.findByRole("button", { name: "Done 100" }));
    mocked.listTasks.mockImplementation(async (filter) => {
      if (filter?.before != null) {
        return new Promise((resolve) => {
          resolveOlder = resolve;
        });
      }
      return ok(listed(all, filter));
    });
    const list = screen.getByRole("list", { name: "Task list" });
    const loader = list.parentElement!.querySelector(":scope > div > span[role=status]")!;
    expect(loader).toBeEmptyDOMElement();
    const page = document.documentElement;
    let scrollTop = 500;
    Object.defineProperty(page, "scrollTop", { configurable: true, get: () => scrollTop });
    rect = { top: 600, bottom: 632 };
    scrollTop = 560;
    fireEvent.scroll(page);

    await waitFor(() => expect(loader).toHaveTextContent("Loading older finished tasks..."));
    expect(loader.parentElement!.querySelector('[aria-hidden="true"].shrink-0')).toBeInTheDocument();

    resolveOlder(ok(older));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Done 200" })).toBeInTheDocument();
      expect(loader).toBeEmptyDOMElement();
      expect(loader.parentElement!.querySelector('[aria-hidden="true"].shrink-0')).toBeNull();
    });
    measured.mockRestore();
    delete (page as { scrollTop?: number }).scrollTop;
  });

  it("does not mount the older tasks loader when there is no next page", async () => {
    renderTasks(app, [task(1, app, "Finished 1", { status: "done" })]);
    fireEvent.click(await screen.findByRole("button", { name: "Done 1" }));
    expect(
      screen.getByRole("list", { name: "Task list" }).parentElement!.querySelector(":scope > div > span[role=status]"),
    ).toBeNull();
  });

  it("does not mount the older tasks loader when the finished tasks fill the first page exactly", async () => {
    renderTasks(
      app,
      Array.from({ length: 100 }, (_, index) => task(index + 1, app, `Finished ${index + 1}`, { status: "done" })),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Done 100" }));
    expect(
      screen.getByRole("list", { name: "Task list" }).parentElement!.querySelector(":scope > div > span[role=status]"),
    ).toBeNull();
  });

  it("uses local text matches offline even with cached server hits", async () => {
    const state = vi.spyOn(connection, "reachability").mockReturnValue("unreachable");
    onTestFinished(() => state.mockRestore());
    const client = renderTasks(app, [task(1, app, "Local text"), task(2, app, "Partial")]);
    client.setQueryData([...queryKeys.tasks, "search", "local"], [2]);
    const search = await screen.findByRole("searchbox", { name: "Search tasks" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    fireEvent.change(search, { target: { value: "local" } });
    act(() => void vi.advanceTimersByTime(250));
    expect(screen.getByRole("button", { name: "Local text" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Partial" })).toBeNull();
  });

  it("shows a hit without the query's particle only after the server answers for that text", async () => {
    const word = "\uac80\uc0c9";
    const query = `${word}\uc744`;
    renderTasks(app, [task(1, app, word), task(2, app, query)]);
    mocked.searchTasks.mockResolvedValueOnce(ok([1, 2])).mockImplementation(() => new Promise(() => {}));
    const search = await screen.findByRole("searchbox", { name: "Search tasks" });
    const result = () => screen.queryByRole("button", { name: word });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    fireEvent.change(search, { target: { value: query } });
    expect(result()).toBeNull();
    expect(screen.getByRole("button", { name: query })).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(250));
    vi.useRealTimers();
    expect(mocked.searchTasks).toHaveBeenCalledWith(query, null, null, true);
    expect(await screen.findByRole("button", { name: word })).toBeInTheDocument();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.change(search, { target: { value: "other" } });
    expect(result()).toBeNull();
    act(() => void vi.advanceTimersByTime(250));
    expect(mocked.searchTasks).toHaveBeenCalledWith("other", null, null, true);
    expect(result()).toBeNull();
  });

  it("shows a task the server found by a document, unless another filter leaves it out", async () => {
    const done = task(2, app, "Finished", { status: "done" });
    renderTasks(app, [task(1, app, "Compare caches"), done, task(3, app, "Unrelated")]);
    mocked.searchTasks.mockResolvedValue(ok([1, 2]));
    const search = await screen.findByRole("searchbox", { name: "Search tasks" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    // No task of the list has the word: only documents, which the list does not load, do.
    fireEvent.change(search, { target: { value: "eviction" } });
    expect(screen.queryByRole("button", { name: "Compare caches" })).toBeNull();
    act(() => void vi.advanceTimersByTime(250));
    vi.useRealTimers();
    expect(await screen.findByRole("button", { name: "Compare caches" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Finished" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unrelated" })).toBeNull();
    const statuses = screen.getByRole("group", { name: "Status filter" });
    fireEvent.click(within(statuses).getByRole("button", { name: "Done" }));
    expect(await screen.findByRole("button", { name: "Finished" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Compare caches" })).toBeNull();
  });

  it("opens the document a task was found by from its row, and closing it returns to the results", async () => {
    renderTasks(app, [task(1, app, "Compare caches"), task(2, app, "Eviction")]);
    const document = {
      id: 5, taskId: 1, name: "report.md", source: "lane:cache", revision: 1, length: 20, createdAt: 0, updatedAt: 0,
    };
    mocked.searchTasks.mockResolvedValue(ok([2, { document, passage: "Eviction by age wins" }]));
    mocked.getTaskDocument.mockResolvedValue(ok({ document, text: "The whole report", nextOffset: null }));
    const search = await screen.findByRole("searchbox", { name: "Search tasks" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    fireEvent.change(search, { target: { value: "eviction" } });
    act(() => void vi.advanceTimersByTime(250));
    vi.useRealTimers();
    const found = await screen.findByRole("button", { name: /^report\.md/ });
    expect(found).toHaveTextContent("Eviction by age wins");
    expect(found.closest("[data-task-row]")).toHaveAttribute("data-task-row", "1");
    expect(screen.getAllByTitle(/^Open document/)).toEqual([found]);

    fireEvent.click(found);
    const viewer = await screen.findByRole("dialog", { name: "report.md" });
    expect(await within(viewer).findByText("The whole report")).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Task details" })).toBeNull();
    fireEvent.click(within(viewer).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "report.md" })).toBeNull());
    expect(search).toHaveValue("eviction");
    expect(screen.getByRole("button", { name: /^report\.md/ })).toBeInTheDocument();
  });

  it("asks the server's search once the text rests and shows an older task it finds beyond the loaded pages", async () => {
    // A full page of newer finished tasks keeps the older one off the loaded pages.
    const newer = Array.from({ length: 100 }, (_, index) => task(index + 101, app, `Finished ${index + 101}`, { status: "done" }));
    renderTasks(app, [task(1, app, "Migrate the database", { status: "done" }), ...newer, task(300, app, "Plan launch")]);
    let resolveSearch!: (result: ReturnType<typeof ok<TaskId[]>>) => void;
    mocked.searchTasks.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSearch = resolve;
        }),
    );
    const search = await screen.findByRole("searchbox", { name: "Search tasks" });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    fireEvent.change(search, { target: { value: " migrate " } });
    act(() => void vi.advanceTimersByTime(249));
    expect(mocked.searchTasks).not.toHaveBeenCalled();
    expect(screen.getByText("Searching older tasks...")).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(1));
    vi.useRealTimers();
    expect(mocked.searchTasks).toHaveBeenCalledWith("migrate", null, null, true);
    // No loaded task matches, so the empty result says the search goes on rather than that nothing matches.
    expect(screen.getByText("Searching older tasks...")).toBeInTheDocument();
    expect(screen.queryByText("No tasks match the search and filters.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Migrate the database" })).toBeNull();

    resolveSearch(ok([1]));
    expect(await screen.findByRole("button", { name: "Migrate the database" })).toBeInTheDocument();
    expect(mocked.listTasks).toHaveBeenCalledWith({ ids: [1] });
    expect(screen.queryByText("Searching older tasks...")).toBeNull();
  });

  it("marks agent auto-start on the row, filters by it and offers it for a new task while Dori is connected", async () => {
    vi.mocked(useDoriConnected).mockReturnValue(true);
    renderTasks(app, [task(3, app, "Write outline", { autopilot: true, autopilotAt: 1_794_441_600 }), task(4, app, "Draft summary")]);

    expect(await screen.findByRole("note", { name: "#3 is set for agent auto-start" })).toHaveTextContent("Agent auto-start");
    fireEvent.click(screen.getByRole("button", { name: "Agent auto-start" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Draft summary" })).toBeNull());
    expect(screen.getByRole("button", { name: "Write outline" })).toBeInTheDocument();
    const form = screen.getByRole("form", { name: "New task" });
    fireEvent.focusIn(within(form).getByLabelText("Task title"));
    fireEvent.click(within(form).getByRole("button", { name: "More options" }));
    expect(within(form).getByRole("checkbox", { name: "Agent auto-start" })).not.toBeChecked();
  });

  it("leaves out agent auto-start while Dori is not connected", async () => {
    renderTasks(app, [task(3, app, "Write outline", { autopilot: true, autopilotAt: 1_794_441_600 })]);

    await screen.findByRole("button", { name: "Write outline" });
    expect(screen.queryByRole("note", { name: "#3 is set for agent auto-start" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Agent auto-start" })).toBeNull();
    const form = screen.getByRole("form", { name: "New task" });
    fireEvent.focusIn(within(form).getByLabelText("Task title"));
    fireEvent.click(within(form).getByRole("button", { name: "More options" }));
    expect(within(form).getByLabelText("Estimate")).toBeInTheDocument();
    expect(within(form).queryByRole("checkbox", { name: "Agent auto-start" })).toBeNull();
  });
});

describe("TaskList of every workspace showing a task", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    mocked.listTaskRelations.mockResolvedValue(ok([]));
    mocked.listTaskDocuments.mockResolvedValue(ok([]));
  });

  /** Renders the list of every workspace with buttons that show #5 and close its details, as the app does. */
  function renderShowing(tasks: Task[]) {
    mocked.listWorkspaces.mockResolvedValue(ok([app]));
    mocked.listTasks.mockImplementation(async (filter) => ok(listed(tasks, filter)));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Page() {
      const [selected, setSelected] = useState<TaskId | null>(null);
      const [shown, setShown] = useState<ShownTask | null>(null);
      return (
        <>
          <button
            onClick={() => {
              setSelected(5);
              setShown({ id: 5 });
            }}
          >
            Show #5
          </button>
          <button onClick={() => setSelected(null)}>Close #5</button>
          <TaskList
            workspace={null}
            view="list"
            selectedTask={selected}
            onSelectTask={setSelected}
            timelineScale="week"
            onTimelineScaleChange={() => {}}
            shownTask={shown}
            onTaskShown={() => setShown(null)}
          />
        </>
      );
    }
    render(
      <QueryClientProvider client={queryClient}>
        <Page />
      </QueryClientProvider>,
    );
  }

  const tasks = () => [task(3, app, "Write outline"), task(5, app, "Ship release", { status: "done" })];
  const search = () => screen.getByRole("searchbox", { name: "Search tasks" });

  it("clears a search hiding the shown task and puts it back once its details close", async () => {
    renderShowing(tasks());
    await screen.findByRole("button", { name: "Write outline" });
    fireEvent.change(search(), { target: { value: "outline" } });

    fireEvent.click(screen.getByRole("button", { name: "Show #5" }));
    await waitFor(() => expect(search()).toHaveValue(""));
    fireEvent.click(screen.getByRole("button", { name: "Close #5" }));
    await waitFor(() => expect(search()).toHaveValue("outline"));
  });

  it("keeps a search changed while the shown task's details were open", async () => {
    renderShowing(tasks());
    await screen.findByRole("button", { name: "Write outline" });
    fireEvent.change(search(), { target: { value: "outline" } });

    fireEvent.click(screen.getByRole("button", { name: "Show #5" }));
    await waitFor(() => expect(search()).toHaveValue(""));
    fireEvent.change(search(), { target: { value: "release" } });
    fireEvent.click(screen.getByRole("button", { name: "Close #5" }));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Task details" })).toBeNull());
    expect(search()).toHaveValue("release");
  });
});

describe("TaskList of every workspace on the timeline", () => {
  // The timeline is lazy-loaded; transform it once here so no test pays for that within its timeout.
  beforeAll(() => import("@/components/task-graph"));

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    mocked.listTaskRelations.mockResolvedValue(ok([]));
    mocked.listTaskDocuments.mockResolvedValue(ok([]));
  });

  /**
   * The timeline's status telling older tasks are loading. Each Astryx toggle button announces its
   * own state through a status inside it; this one is outside every button.
   */
  const pastStatus = (timeline: HTMLElement) =>
    within(timeline).queryAllByRole("status").find((status) => status.closest("button") === null);

  it("shows the older tasks loading indicator at the past edge only while another page loads, and none once no page is left", async () => {
    // A full page of finished tasks, so an older one may follow, and an open task the timeline shows meanwhile.
    const tasks = [
      task(300, app, "Plan launch"),
      ...Array.from({ length: 100 }, (_, index) => task(index + 101, app, `Finished ${index + 101}`, { status: "done" })),
    ];
    const older = Array.from({ length: 50 }, (_, index) => task(index + 51, app, `Finished ${index + 51}`, { status: "done" }));
    let resolveOlder!: (result: ReturnType<typeof ok<Task[]>>) => void;
    mocked.listWorkspaces.mockResolvedValue(ok([app]));
    mocked.listTasks.mockImplementation(async (filter) => {
      if (filter?.before != null) {
        return new Promise((resolve) => {
          resolveOlder = resolve;
        });
      }
      return ok(listed([...older, ...tasks], filter));
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <TaskList
          workspace={null}
          view="timeline"
          selectedTask={null}
          onSelectTask={() => {}}
          timelineScale="week"
          onTimelineScaleChange={() => {}}
        />
      </QueryClientProvider>,
    );

    // While finished tasks are hidden, none load.
    const timeline = await screen.findByRole("region", { name: "Task timeline" });
    expect(pastStatus(timeline)).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "Show finished" }));
    await waitFor(() => expect(pastStatus(timeline)).toBeEmptyDOMElement());
    const status = pastStatus(timeline)!;

    act(() => flow.onMove?.(null, { x: 1, y: 0, zoom: 1 }));
    await waitFor(() => expect(status).toHaveTextContent("Loading older finished tasks..."));
    const spinner = status.parentElement!.querySelector('[aria-hidden="true"]');
    expect(spinner).toBeInTheDocument();

    // Short of a full page, the page that came in is the last one.
    resolveOlder(ok(older));
    await waitFor(() => expect(status).not.toBeInTheDocument());
    expect(spinner).not.toBeInTheDocument();
    expect(pastStatus(timeline)).toBeUndefined();
  });

  it("asks for older tasks only while the view moves toward the past, not down or nowhere at the bottom row", async () => {
    const done = Array.from({ length: 150 }, (_, index) => task(index + 1, app, `Finished ${index + 1}`, { status: "done" }));
    mocked.listWorkspaces.mockResolvedValue(ok([app]));
    mocked.listTasks.mockImplementation(async (filter) =>
      filter?.before != null ? new Promise(() => {}) : ok(listed([task(300, app, "Plan launch"), ...done], filter)),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <TaskList
          workspace={null}
          view="timeline"
          selectedTask={null}
          onSelectTask={() => {}}
          timelineScale="week"
          onTimelineScaleChange={() => {}}
        />
      </QueryClientProvider>,
    );
    const timeline = await screen.findByRole("region", { name: "Task timeline" });
    fireEvent.click(screen.getByRole("button", { name: "Show finished" }));
    await waitFor(() => expect(pastStatus(timeline)).toBeEmptyDOMElement());
    const olderPages = () => mocked.listTasks.mock.calls.filter(([filter]) => filter?.before != null).length;

    // Down to the bottom row, then a wheel turning there, where the view no longer moves.
    act(() => flow.onMoveStart?.(null, { x: 0, y: -100, zoom: 1 }));
    act(() => flow.onMove?.(null, { x: 0, y: -400, zoom: 1 }));
    act(() => flow.onMoveStart?.(null, { x: 0, y: -400, zoom: 1 }));
    act(() => flow.onMove?.(null, { x: 0, y: -400, zoom: 1 }));
    act(() => flow.onMove?.(null, { x: 0, y: -400, zoom: 1 }));
    expect(olderPages()).toBe(0);
    expect(pastStatus(timeline)).toBeEmptyDOMElement();

    // Left, toward the earliest bar.
    act(() => flow.onMove?.(null, { x: 1, y: -400, zoom: 1 }));
    await waitFor(() => expect(pastStatus(timeline)).toHaveTextContent("Loading older finished tasks..."));
    expect(olderPages()).toBe(1);
  });
});
