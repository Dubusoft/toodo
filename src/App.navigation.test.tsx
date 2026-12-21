import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchDoriConfig } from "@/web/dori-config";
import { ApiFailure } from "@/web/session";
import { useSupervisorStatus } from "@/web/supervisor-status";
import {
  chooseOption,
  goBack,
  herdr,
  mocked,
  openDetails,
  renderApp,
  renderWorkspace,
  setUpApp,
  showSettings,
  task,
  taskList,
  toodo,
} from "@/test/app";

// Each test picks whether Dori is set up on the server; while it is, its agents' status has not come yet.
vi.mock("@/web/dori-config", () => ({ fetchDoriConfig: vi.fn(), fetchDoriModels: vi.fn(), saveDoriConfig: vi.fn() }));
vi.mock("@/web/supervisor-status", async (original) => ({
  ...(await original<typeof import("@/web/supervisor-status")>()),
  useSupervisorStatus: vi.fn(),
}));
// A lane's live terminal mounts xterm, which jsdom cannot run.
vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("@/test/fake-xterm")).FakeTerminal }));
vi.mock("@xterm/addon-fit", async () => ({ FitAddon: (await import("@/test/fake-xterm")).FakeFitAddon }));
vi.mock("@xterm/addon-webgl", async () => ({ WebglAddon: (await import("@/test/fake-xterm")).FakeWebglAddon }));

/** Sets Dori up on the server, which shows the Agents page. */
function connectDori() {
  vi.mocked(fetchDoriConfig).mockResolvedValue({ path: "/home/a/.dori/config.json", present: true, error: null, entries: [] });
}

/** Reports lane `ap-<task>-1` working on each of `tasks`, as Dori's status does. */
function lanesWorkingOn(...tasks: number[]) {
  vi.mocked(useSupervisorStatus).mockReturnValue({
    snapshot: {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: tasks.map((task) => ({
        key: `ap-${task}-1`,
        status: "working",
        task,
        machine: "local",
        model: null,
        ageMin: 1,
        progress: null,
        screen: null,
      })),
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    },
    error: null,
  });
}

/** The card of lane `key` on the Agents page. */
function laneCard(key: string): HTMLElement {
  const list = screen.getByRole("list", { name: "Agents at work" });
  return within(list.querySelector<HTMLElement>(`[data-lane="${key}"]`)!).getByRole("button");
}

describe("App: search, command palette, and navigation", () => {
  setUpApp();
  beforeEach(() => {
    // By default the server runs without Dori: it answers /api/dori/config with 404.
    vi.mocked(fetchDoriConfig).mockRejectedValue(new ApiFailure(404, "404 Not Found", null));
    vi.mocked(useSupervisorStatus).mockReturnValue({ snapshot: null, error: null });
  });

  it("searches tasks and filters them by status and type in every task view", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15));
    const plannedAt = new Date(2026, 5, 1).getTime() / 1000;
    const planned = { ...task(0, 1, "").milestones, plannedAt };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [
        task(1, 1, "Add storage", { description: "SQLite schema", milestones: planned }),
        task(2, 1, "Fix login", { taskType: "fix", status: "in_progress", milestones: planned }),
        task(3, 2, "Fix ssh", { taskType: "fix", milestones: planned }),
      ],
    });
    await renderWorkspace();

    const tasks = await taskList();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), { target: { value: "sqlite" } });
    expect(within(tasks).getByText("Add storage")).toBeInTheDocument();
    expect(within(tasks).queryByText("Fix login")).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("group", { name: "Status filter" })).getByRole("button", { name: "In progress" }));
    expect(await screen.findByText("No tasks match the search and filters.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(within(screen.getByRole("region", { name: "Tasks" })).getAllByRole("listitem")).toHaveLength(2);
    // Selected statuses add up: Ready alone, then Ready and In progress together.
    const statusFilter = screen.getByRole("group", { name: "Status filter" });
    fireEvent.click(within(statusFilter).getByRole("button", { name: "Ready" }));
    expect(within(screen.getByRole("region", { name: "Tasks" })).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(within(statusFilter).getByRole("button", { name: "In progress" }));
    expect(within(screen.getByRole("region", { name: "Tasks" })).getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));

    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    const timeline = await screen.findByRole("region", { name: "Task timeline" });
    expect(await within(timeline).findByText("Add storage")).toBeInTheDocument();
    chooseOption(screen.getByRole("combobox", { name: "Type filter" }), "Bug fix");
    expect(await within(timeline).findByText("Fix ssh")).toBeInTheDocument();
    expect(within(timeline).getByText("Fix login")).toBeInTheDocument();
    expect(within(timeline).queryByText("Add storage")).not.toBeInTheDocument();

    // The filters stay when switching to the list of every workspace.
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), { target: { value: "SSH" } });
    const all = screen.getByRole("region", { name: "Tasks" });
    expect(within(all).getAllByRole("listitem")).toHaveLength(1);
    expect(within(all).getByText("Fix ssh")).toBeInTheDocument();
  });

  it("finds a task by its number in any workspace, first, with the text matches", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [
        task(1, 1, "Add storage"),
        task(2, 1, "Follow up on 3", { status: "in_progress" }),
        task(3, 2, "Fix ssh"),
      ],
    });
    await renderWorkspace();

    const tasks = await taskList();
    const search = screen.getByRole("searchbox", { name: "Search tasks" });
    fireEvent.change(search, { target: { value: "#3" } });
    const match = within(tasks).getByRole("list", { name: "Task number match" });
    expect(within(match).getByText("Fix ssh")).toBeInTheDocument();
    expect(within(match).getByText("herdr")).toBeInTheDocument();
    expect(within(tasks).getAllByRole("listitem")).toHaveLength(1);

    fireEvent.change(search, { target: { value: "3" } });
    const rows = within(tasks).getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("data-task-row"))).toEqual(["3", "2"]);

    fireEvent.click(within(screen.getByRole("group", { name: "Status filter" })).getByRole("button", { name: "In progress" }));
    expect(within(tasks).queryByRole("list", { name: "Task number match" })).not.toBeInTheDocument();
    expect(within(tasks).getByText("Follow up on 3")).toBeInTheDocument();
  });

  it("loads a finished task older than the loaded pages when a search names its number", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    const old = task(3, 1, "Old storage work", { status: "done", resolution: "completed" });
    mocked.listTasks.mockImplementation(async (filter) => ({
      status: "ok",
      data: filter?.ids ? [old].filter((entry) => filter.ids?.includes(entry.id)) : filter?.statuses?.includes("planned") ? [task(9, 1, "Add search")] : [],
    }));
    await renderWorkspace();

    const tasks = await taskList();
    expect(within(tasks).queryByText("Old storage work")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks" }), { target: { value: "#3" } });
    const match = await screen.findByRole("list", { name: "Task number match" });
    expect(within(match).getByText("Old storage work")).toBeInTheDocument();
    expect(mocked.listTasks).toHaveBeenCalledWith({ ids: [3] });
  });

  it("shows a finished task found by ID on the timeline even outside the selected year", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15));
    const milestones = task(0, 1, "").milestones;
    const old = task(1747, 1, "Old storage work", {
      status: "done",
      resolution: "completed",
      milestones: {
        ...milestones,
        plannedAt: new Date(2025, 5, 1).getTime() / 1000,
        startedAt: new Date(2025, 5, 1).getTime() / 1000,
        completedAt: new Date(2025, 5, 2).getTime() / 1000,
      },
    });
    const current = task(9, 1, "Follow up on #1747", {
      milestones: { ...milestones, plannedAt: new Date(2026, 5, 1).getTime() / 1000 },
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockImplementation(async (filter) => ({
      status: "ok",
      data: filter?.ids?.includes(old.id) ? [old] : filter?.statuses?.includes("planned") ? [current] : [],
    }));
    renderApp();
    const timeline = await screen.findByRole("region", { name: "Task timeline" });
    chooseOption(within(timeline).getByRole("combobox", { name: "Timeline period" }), "2026");
    const statuses = screen.getByRole("group", { name: "Status filter" });
    fireEvent.click(within(statuses).getByRole("button", { name: "Done" }));
    const search = screen.getByRole("searchbox", { name: "Search tasks" });

    fireEvent.change(search, { target: { value: "#1747" } });

    expect(await screen.findByText("Old storage work")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "1747" } });
    expect(screen.getByText("Old storage work")).toBeInTheDocument();
    fireEvent.click(within(statuses).getByRole("button", { name: "Done" }));
    expect(screen.queryByText("Old storage work")).not.toBeInTheDocument();
  });

  it("jumps to a task and runs actions from the command palette opened with Ctrl+K or Cmd+K", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [task(1, 1, "Add storage"), task(2, 2, "Ship pane events")],
    });
    await renderWorkspace();
    await taskList();

    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const palette = screen.getByRole("dialog", { name: "Command palette" });
    const search = within(palette).getByRole("combobox", { name: "Search actions and tasks" });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "#2" } });
    // The first match is highlighted, so Enter runs it.
    const highlighted = (field: HTMLElement) => document.getElementById(field.getAttribute("aria-activedescendant") ?? "");
    await waitFor(() => expect(highlighted(search)).toHaveTextContent("#2 Ship pane events"));
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.queryByRole("dialog", { name: "Command palette" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "herdr" })).toBeInTheDocument();
    // The loading sheet has the same landmark name and is replaced once the details load.
    await waitFor(() => {
      const details = screen.getByRole("complementary", { name: "Task details" });
      expect(within(details).getByRole("heading", { name: "Ship pane events" })).toBeInTheDocument();
    });

    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    const again = screen.getByRole("combobox", { name: "Search actions and tasks" });
    fireEvent.change(again, { target: { value: "show recap" } });
    await waitFor(() => expect(highlighted(again)).toHaveTextContent("Show the recap"));
    fireEvent.keyDown(again, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Recap" })).toHaveAttribute("aria-pressed", "true");

    // Escape closes the palette without running anything.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search actions and tasks" }), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Command palette" })).not.toBeInTheDocument();
  });

  it("moves between tasks with j and k and opens their details without the mouse, but not while typing", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [task(1, 1, "Add storage"), task(2, 1, "Add UI"), task(3, 1, "Write docs")],
    });
    await renderWorkspace();
    const list = await taskList();
    const titles = () => [...list.querySelectorAll<HTMLElement>("[data-task-title]")];
    await waitFor(() => expect(titles()).toHaveLength(3));
    const [first, second, third] = titles();

    fireEvent.keyDown(document.body, { key: "j" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "j" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "j" });
    fireEvent.keyDown(third, { key: "k" });
    expect(second).toHaveFocus();

    // Enter on the focused title presses it, which opens the details; j then shows the next task's.
    fireEvent.click(second);
    const details = await screen.findByRole("complementary", { name: "Task details" });
    expect(within(details).getByText(second.textContent!)).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "j" });
    expect(await within(details).findByText(third.textContent!)).toBeInTheDocument();
    expect(third).toHaveFocus();

    // Typed into a field, the letters stay text.
    const searchField = screen.getByRole("searchbox", { name: "Search tasks" });
    searchField.focus();
    fireEvent.keyDown(searchField, { key: "k" });
    fireEvent.keyDown(searchField, { key: "?" });
    expect(searchField).toHaveFocus();
    expect(within(details).getByText(third.textContent!)).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).not.toBeInTheDocument();

    third.focus();
    fireEvent.keyDown(third, { key: "/" });
    expect(searchField).toHaveFocus();
    searchField.blur();
    fireEvent.keyDown(document.body, { key: "?" });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toHaveTextContent("Open the command palette");
  });

  it("starts on All workspaces and keeps the timeline scale and task drafts while navigating", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage"), task(3, 2, "Fix ssh")] });
    renderApp();

    expect(await screen.findByRole("heading", { name: "All workspaces" })).toBeInTheDocument();
    const timeline = await screen.findByRole("region", { name: "Task timeline" });
    fireEvent.click(within(timeline).getByRole("button", { name: "Day" }));

    fireEvent.click(screen.getByRole("button", { name: /^toodo/ }));
    fireEvent.focusIn(await screen.findByLabelText("Task title"));
    fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "Half-written task" } });
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    chooseOption(screen.getByRole("combobox", { name: "Task type" }), "Bug fix");
    fireEvent.click(screen.getByRole("button", { name: /^herdr/ }));
    expect(await screen.findByRole("heading", { name: "herdr" })).toBeInTheDocument();
    expect(screen.getByLabelText("Task title")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: /^toodo/ }));
    expect(await screen.findByLabelText("Task title")).toHaveValue("Half-written task");
    fireEvent.focusIn(screen.getByLabelText("Task title"));
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    expect(screen.getByRole("combobox", { name: "Task type" })).toHaveTextContent("Bug fix");

    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    expect(
      within(await screen.findByRole("region", { name: "Task timeline" })).getByRole("button", { name: "Day" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    fireEvent.click(screen.getByRole("button", { name: "Timeline" }));
    expect(
      within(await screen.findByRole("region", { name: "Task timeline" })).getByRole("button", { name: "Day" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  /** Lays the window out as a phone's, narrower than the md breakpoint. */
  function phoneWindow() {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 47.99rem)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  }

  it("shows no Agents tab or palette command while Dori is not connected", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    renderApp();
    await screen.findByRole("button", { name: "Recap" });
    // The chat's button leaves once the server answers that it runs without Dori.
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Open chat/ })).not.toBeInTheDocument());

    const nav = (await screen.findByRole("button", { name: "Recap" })).parentElement!;
    expect(within(nav).getAllByRole("button").map((button) => button.textContent)).toEqual(["Recap", "All workspaces"]);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const palette = screen.getByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox", { name: "Search actions and tasks" }), { target: { value: "show" } });
    expect(await within(palette).findByText("Show the recap")).toBeInTheDocument();
    expect(within(palette).queryByText("Show agents")).not.toBeInTheDocument();
  });

  it("shows one Agents tab while Dori is connected, which opens the list, a lane in its place picked from it, and back", async () => {
    connectDori();
    lanesWorkingOn(1, 2);
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage"), task(2, 1, "Fix redirect")] });
    renderApp();

    const agents = await screen.findByRole("button", { name: "Agents" });
    const nav = agents.parentElement!;
    expect(within(nav).getAllByRole("button").map((button) => button.textContent)).toEqual(["Agents", "Recap", "All workspaces"]);
    expect(agents).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(agents);
    expect(window.location.search).toBe("?view=agents");
    expect(await screen.findByRole("heading", { level: 2, name: "Agents" })).toBeInTheDocument();
    expect(agents).toHaveAttribute("aria-pressed", "true");

    expect(screen.queryByRole("button", { name: "Live screens" })).not.toBeInTheDocument();
    // The list shows alone, no lane beside it, until a card is picked.
    await waitFor(() => laneCard("ap-1-1"));
    expect(screen.queryByRole("region", { name: /^Lane / })).not.toBeInTheDocument();

    // A card shows its lane in the list's place, in a new history entry and no dialog.
    const entries = window.history.length;
    fireEvent.click(laneCard("ap-2-1"));
    expect(window.location.search).toBe("?view=agents&lane=ap-2-1");
    expect(window.history.length).toBe(entries + 1);
    expect(await screen.findByRole("region", { name: "Lane ap-2-1" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Agents at work" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(agents).toHaveAttribute("aria-pressed", "true");

    await goBack();
    expect(window.location.search).toBe("?view=agents");
    await waitFor(() => laneCard("ap-2-1"));
    expect(screen.queryByRole("region", { name: "Lane ap-2-1" })).not.toBeInTheDocument();
  });

  it("opens an old live screens address on the Agents page, on the lane it names", async () => {
    connectDori();
    lanesWorkingOn(1, 2);
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage"), task(2, 1, "Fix redirect")] });
    window.history.replaceState(null, "", "/?view=work&lane=ap-2-1");
    renderApp();

    expect(await screen.findByRole("region", { name: "Lane ap-2-1" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Agents at work" })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Show lane ap-2-1" })).toHaveAttribute("aria-current", "true");
  });

  it("opens the Agents page from the command palette while Dori is connected", async () => {
    connectDori();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    renderApp();
    await screen.findByRole("button", { name: "Agents" });

    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const search = screen.getByRole("combobox", { name: "Search actions and tasks" });
    fireEvent.change(search, { target: { value: "show agents" } });
    await waitFor(() => expect(document.getElementById(search.getAttribute("aria-activedescendant") ?? "")).toHaveTextContent("Show agents"));
    fireEvent.keyDown(search, { key: "Enter" });
    expect(window.location.search).toBe("?view=agents");
    expect(await screen.findByRole("heading", { level: 2, name: "Agents" })).toBeInTheDocument();
  });

  it("moves an agents address, or an old live screens one, to the timeline in that entry's place while Dori is not connected", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    for (const address of ["/?view=agents&task=1", "/?view=agents&lane=ap-1-1", "/?view=work&lane=ap-1-1"]) {
      window.history.replaceState(null, "", address);
      const entries = window.history.length;
      const { unmount } = renderApp();
      expect(await screen.findByRole("region", { name: "Task timeline" })).toBeInTheDocument();
      expect(window.location.search).toBe("");
      expect(window.history.length).toBe(entries);
      unmount();
    }
  });

  it("starts a phone opened at the bare address on the timeline while Dori is not connected, in place of that entry", async () => {
    phoneWindow();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    const entries = window.history.length;
    renderApp();

    expect(await screen.findByRole("region", { name: "Task timeline" })).toBeInTheDocument();
    expect(window.location.search).toBe("?view=timeline");
    expect(window.history.length).toBe(entries);
    expect(screen.queryByRole("heading", { level: 2, name: "Agents" })).not.toBeInTheDocument();
  });

  it("starts a phone opened at the bare address on the agents page, in place of that entry, and moves to the timeline explicitly", async () => {
    phoneWindow();
    connectDori();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    const entries = window.history.length;
    renderApp();

    expect(await screen.findByRole("heading", { level: 2, name: "Agents" })).toBeInTheDocument();
    expect(window.location.search).toBe("?view=agents");
    expect(window.history.length).toBe(entries);

    fireEvent.click(await screen.findByRole("button", { name: "All workspaces" }));
    expect(window.location.search).toBe("?view=timeline");
    expect(await screen.findByRole("region", { name: "Task timeline" })).toBeInTheDocument();
    await goBack();
    expect(window.location.search).toBe("?view=agents");
    expect(await screen.findByRole("heading", { level: 2, name: "Agents" })).toBeInTheDocument();
  });

  it("keeps a phone opened with parameters, and a desktop, where the address says", async () => {
    phoneWindow();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    window.history.replaceState(null, "", "/?view=list");
    const { unmount } = renderApp();
    expect(await taskList()).toBeInTheDocument();
    expect(window.location.search).toBe("?view=list");
    unmount();

    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    window.history.replaceState(null, "", "/");
    renderApp();
    expect(await screen.findByRole("region", { name: "Task timeline" })).toBeInTheDocument();
    expect(window.location.search).toBe("");
    expect(screen.queryByRole("heading", { level: 2, name: "Agents" })).not.toBeInTheDocument();
  });

  it("closes a task a phone was opened at, as by a notification, to the agents page in that entry's place", async () => {
    phoneWindow();
    connectDori();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage"), task(2, 1, "Fix redirect")] });
    window.history.replaceState(null, "", "/?task=2");
    const entries = window.history.length;
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "Close details" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Agents" })).toBeInTheDocument();
    expect(window.location.search).toBe("?view=agents");
    expect(window.history.length).toBe(entries);
  });

  it("counts the threads waiting on an answer in the phone header", async () => {
    phoneWindow();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    const thread = (id: number, awaitingAt: number | null) => ({
      id,
      channelId: 1,
      title: `Thread ${id}`,
      taskId: null,
      status: "open" as const,
      createdAt: 1,
      closedAt: null,
      unread: 0,
      lastMessageAt: null,
      lastMessage: null,
      awaitingAt,
      stickyNoteId: null,
    });
    mocked.listChatThreads.mockResolvedValue({ status: "ok", data: [thread(1, 10), thread(2, 20), thread(3, null)] as never });
    renderApp();

    expect(await screen.findByRole("button", { name: "Needs answer: 2" })).toBeInTheDocument();
  });

  it("opens the phone menu as a modal drawer and returns focus when it closes", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    await renderWorkspace();

    const open = screen.getByRole("button", { name: "Open menu" });
    fireEvent.click(open);
    const menu = screen.getByRole("dialog", { name: "Menu" });
    expect(menu).toHaveAttribute("aria-modal", "true");
    expect(within(menu).getByRole("button", { name: "Close menu" })).toHaveFocus();
    expect(open.closest("[inert]")).not.toBeNull();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Menu" })).not.toBeInTheDocument();
    expect(open.closest("[inert]")).toBeNull();
    expect(open).toHaveFocus();
  });

  it("opens the task a clicked notification asks for and keeps it in the address", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 15));
    const plannedAt = new Date(2026, 5, 1).getTime() / 1000;
    const milestones = { ...task(0, 1, "").milestones, plannedAt, startedAt: plannedAt + 3600 };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [
        task(1, 1, "Add storage", { status: "in_progress", milestones }),
        task(2, 1, "Fix redirect", { status: "in_progress", milestones }),
      ],
    });
    window.history.replaceState(null, "", "/?task=2");

    renderApp();

    const timeline = await screen.findByRole("region", { name: "Task timeline" });
    const details = await within(timeline).findByRole("complementary", { name: "Task details" });
    expect(within(details).getByRole("heading", { name: "Fix redirect" })).toBeInTheDocument();
    expect(window.location.search).toBe("?task=2");
  });

  it("keeps the workspace, view, and selected task in the address for back, forward, and reload", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [task(1, 1, "Add storage"), task(2, 1, "Fix redirect")],
    });
    const { unmount } = renderApp();
    fireEvent.click(await screen.findByRole("button", { name: /^toodo/ }, { timeout: 5000 }));
    expect(window.location.search).toBe("?workspace=1");
    let details = await openDetails("Fix redirect");
    expect(window.location.search).toBe("?workspace=1&task=2");
    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    fireEvent.click(await screen.findByRole("button", { name: "List" }));
    expect(window.location.search).toBe("?view=list");

    // Back returns to the All workspaces timeline, then to the workspace with its task open.
    await goBack();
    expect(window.location.search).toBe("");
    expect(await screen.findByRole("button", { name: "Timeline", pressed: true })).toBeInTheDocument();
    await goBack();
    details = await screen.findByRole("complementary", { name: "Task details" });
    expect(within(details).getByRole("heading", { name: "Fix redirect" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "toodo" })).toBeInTheDocument();

    // A reload, or the copied address opened anew, shows the same workspace and task.
    unmount();
    renderApp();
    details = await screen.findByRole("complementary", { name: "Task details" });
    expect(within(details).getByRole("heading", { name: "Fix redirect" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "toodo" })).toBeInTheDocument();
  });

  it("closes the topmost open window on back before leaving the page, and leaves no entry behind when one is closed", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage"), task(2, 1, "Fix redirect")] });
    await renderWorkspace();
    const page = window.history.length;
    const settings = () => screen.queryByRole("dialog", { name: "Settings" });
    const details = () => screen.queryByRole("complementary", { name: "Task details" });
    /** Runs `action`, which closes a window, and waits for the back it takes the window's entry off with. */
    const closeBy = (action: () => void) =>
      act(async () => {
        const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
        action();
        await popped;
      });

    // Back closes the settings opened over a task's details, then the details, on the same page.
    await openDetails("Fix redirect");
    await showSettings();
    await waitFor(() => expect(window.history.length).toBe(page + 2));
    await goBack();
    expect(settings()).not.toBeInTheDocument();
    expect(details()).toBeInTheDocument();
    expect(window.location.search).toBe("?workspace=1&task=2");
    await goBack();
    await waitFor(() => expect(details()).not.toBeInTheDocument());
    expect(window.location.search).toBe("?workspace=1");

    // Closed with their close buttons, they take their entries back off, however often they open.
    for (let round = 0; round < 2; round++) {
      await showSettings();
      await waitFor(() => expect(window.history.length).toBe(page + 1));
      await closeBy(() => fireEvent.click(within(settings()!).getAllByRole("button", { name: "Close settings" })[0]));
      expect(settings()).not.toBeInTheDocument();
      await openDetails("Add storage");
      await closeBy(() => fireEvent.click(screen.getByRole("button", { name: "Close details" })));
      expect(details()).not.toBeInTheDocument();
      expect(window.location.search).toBe("?workspace=1");
    }
    expect(window.history.length).toBe(page + 1);

    // With nothing open, back leaves the workspace for the page before it.
    await goBack();
    expect(window.location.search).toBe("");
    expect(await screen.findByRole("heading", { name: "All workspaces" })).toBeInTheDocument();
  });

  const taskThread = {
    id: 5,
    channelId: 1,
    title: "#1 Add storage",
    taskId: 1,
    status: "open" as const,
    createdAt: 1,
    closedAt: null,
    unread: 0,
    lastMessageAt: null,
    lastMessage: null,
    awaitingAt: null,
    awaitingQuestion: null,
    stickyNoteId: null,
  };

  it("opens a task's work in chat when it has no lane", async () => {
    connectDori();
    lanesWorkingOn();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    mocked.listChatThreads.mockResolvedValue({ status: "ok", data: [taskThread] });
    window.history.replaceState(null, "", "/?view=list");
    renderApp();
    await openDetails("Add storage");

    fireEvent.click(await screen.findByRole("button", { name: "Open work" }));

    expect(await screen.findByRole("dialog", { name: "Chat" })).toBeInTheDocument();
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 5 }, null));
    expect(await screen.findByRole("heading", { name: "#1 Add storage" })).toBeInTheDocument();
  });

  it("opens an address naming a task's thread, as a notification does, in chat without a lane", async () => {
    connectDori();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    mocked.listChatThreads.mockResolvedValue({ status: "ok", data: [taskThread] });
    // The details wait for Dori's status to tell whether the task has a lane, whose screen the thread would move to.
    lanesWorkingOn();
    window.history.replaceState(null, "", "/?chat=1&thread=5");
    renderApp();

    const details = await screen.findByRole("complementary", { name: "Task details" });
    expect(within(details).getByRole("heading", { name: "Add storage" })).toBeInTheDocument();
    expect(await screen.findByRole("dialog", { name: "Chat" })).toBeInTheDocument();
    await waitFor(() => expect(mocked.listChat).toHaveBeenCalledWith({ thread: 5 }, null));
    expect(await screen.findByRole("heading", { name: "#1 Add storage" })).toBeInTheDocument();
  });

  it("routes a task's thread address to its lane rather than chat", async () => {
    connectDori();
    lanesWorkingOn(1);
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    mocked.listChatThreads.mockResolvedValue({ status: "ok", data: [taskThread] });
    window.history.replaceState(null, "", "/?chat=1&thread=5&task=1");
    renderApp();
    expect(await screen.findByRole("region", { name: "Lane ap-1-1" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Chat" })).toBeNull();
  });

  it("opens a lane from the navigation on the Agents page, and a task from the main view on its details alone", async () => {
    connectDori();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    lanesWorkingOn(1);
    window.history.replaceState(null, "", "/?view=list");
    renderApp();

    // From the main view the details open with the work area closed.
    await openDetails("Add storage");
    expect(await screen.findByRole("button", { name: "Open work" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Lane ap-1-1" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close details" }));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Task details" })).not.toBeInTheDocument());

    // From the navigation the same task's lane shows on the Agents page, in the list's place, in no sheet.
    fireEvent.click(await screen.findByRole("button", { name: "Show lane ap-1-1" }));
    expect(window.location.search).toBe("?view=agents&lane=ap-1-1");
    expect(await screen.findByRole("region", { name: "Lane ap-1-1" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Agents at work" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open work" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows a lane from the navigation or an Agents card on the Agents page, never on the All workspaces timeline", async () => {
    connectDori();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage"), task(2, 1, "Fix redirect")] });
    lanesWorkingOn(1, 2);

    // From a workspace page the lane shows on the Agents page, highlighted in the navigation.
    window.history.replaceState(null, "", "/?workspace=1");
    const workspacePage = renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Show lane ap-2-1" }));
    expect(window.location.search).toBe("?view=agents&lane=ap-2-1");
    expect(await screen.findByRole("region", { name: "Lane ap-2-1" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Task timeline" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show lane ap-2-1" })).toHaveAttribute("aria-current", "true");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Another lane from the navigation only swaps the lane shown.
    fireEvent.click(screen.getByRole("button", { name: "Show lane ap-1-1" }));
    expect(window.location.search).toBe("?view=agents&lane=ap-1-1");
    expect(await screen.findByRole("region", { name: "Lane ap-1-1" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Lane ap-2-1" })).not.toBeInTheDocument();
    workspacePage.unmount();

    // From the Agents page a card shows its lane there, and no task's details.
    window.history.replaceState(null, "", "/?view=agents");
    renderApp();
    fireEvent.click(await waitFor(() => laneCard("ap-2-1")));
    expect(window.location.search).toBe("?view=agents&lane=ap-2-1");
    expect(await screen.findByRole("region", { name: "Lane ap-2-1" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens an address naming a thread and its task in the task's details without waiting for the threads", async () => {
    connectDori();
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [task(1, 1, "Add storage")] });
    let listed: (reply: { status: "ok"; data: (typeof taskThread)[] }) => void = () => {};
    mocked.listChatThreads.mockReturnValue(new Promise((resolve) => (listed = resolve)));
    lanesWorkingOn();
    window.history.replaceState(null, "", "/?chat=1&thread=5&task=1");
    renderApp();

    // The details open while the threads are still loading, so the task did not come from looking the thread up.
    const details = await screen.findByRole("complementary", { name: "Task details" });
    expect(within(details).getByRole("heading", { name: "Add storage" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Chat" })).not.toBeInTheDocument();
    listed({ status: "ok", data: [taskThread] });
    expect(await screen.findByRole("dialog", { name: "Chat" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "#1 Add storage" })).toBeInTheDocument();
  });
});
