import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDoriConnected } from "@/components/dori-config-panel";
import { WorkScreen } from "@/components/work-screen";
import type { Task, Workspace } from "@/lib/bindings";
import { belowLg } from "@/lib/narrow";
import { useTasks, useWorkspaces } from "@/lib/queries";
import type { SupervisorLane, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { en } from "@/locales/en";
import { useSupervisorStatus } from "@/web/supervisor-status";

vi.mock("@/web/supervisor-status", async (original) => ({
  ...(await original<typeof import("@/web/supervisor-status")>()),
  useSupervisorStatus: vi.fn(),
}));
vi.mock("@/lib/queries", async (original) => ({
  ...(await original<typeof import("@/lib/queries")>()),
  useTasks: vi.fn(),
  useWorkspaces: vi.fn(),
}));
vi.mock("@/components/dori-config-panel", async (original) => ({
  ...(await original<typeof import("@/components/dori-config-panel")>()),
  useDoriConnected: vi.fn(),
}));
// A lane's watch attaches at once, as one the supervisor serves does.
vi.mock("@/components/lane-watch", () => ({
  LaneWatch: ({ label, onReady }: { label: string; onReady: () => void }) => {
    useEffect(onReady, []);
    return <div role="group" aria-label={label} />;
  },
}));
// The details' row stands in for the task it is given, which is what the page chooses.
vi.mock("@/components/task-row", () => ({
  TaskRow: ({ task }: { task: Task }) => <li>{task.title}</li>,
}));

const t = en.app.work;

function lane(key: string, overrides: Partial<SupervisorLane> = {}): SupervisorLane {
  return { key, status: "working", task: null, machine: "local", model: null, ageMin: 5, progress: null, screen: null, ...overrides };
}

const lanes = [
  lane("ap-7-1", { task: 7, screen: { text: "$ npm test" } }),
  lane("ap-8-1", { task: 8 }),
  lane("solo"),
  lane("ap-9-1", { status: "closed", task: 9 }),
];

const snapshot = (shown: SupervisorLane[]): SupervisorStatusSnapshot => ({ at: Date.now(), status: [], quota: null, lanes: shown });
const task = (id: number, title: string) => ({ id, workspaceId: 1, title }) as Task;

function show(laneKey: string | null, state: { snapshot: SupervisorStatusSnapshot | null; error?: string } = { snapshot: snapshot(lanes) }) {
  vi.mocked(useSupervisorStatus).mockReturnValue({ snapshot: state.snapshot, error: state.error ?? null });
  const onSelectLane = vi.fn();
  const onShowAgents = vi.fn();
  // A lane's view opens on its conversation, read through the query client; signed out, as here, no request goes out.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (key: string | null) => (
    <QueryClientProvider client={queryClient}>
      <WorkScreen laneKey={key} onSelectLane={onSelectLane} onShowAgents={onShowAgents} />
    </QueryClientProvider>
  );
  const { rerender } = render(page(laneKey));
  return { onSelectLane, onShowAgents, showLane: (key: string | null) => rerender(page(key)) };
}

/** Lane `key`'s live screen, once its view's Terminal is opened: the view opens on the lane's conversation. */
async function liveScreen(key: string) {
  const view = screen.getByRole("region", { name: `Lane ${key}` });
  fireEvent.click(within(view).getByRole("radio", { name: en.details.lane.terminalDebug }));
  return within(view).findByRole("group", { name: `Live screen of ${key}` });
}

beforeEach(() => {
  vi.mocked(useDoriConnected).mockReturnValue(true);
  vi.mocked(useWorkspaces).mockReturnValue({ data: [{ id: 1, name: "toodo" } as Workspace] } as ReturnType<typeof useWorkspaces>);
  vi.mocked(useTasks).mockReturnValue({
    data: [task(7, "Add the work page"), task(8, "Fix login"), task(9, "Old work")],
  } as ReturnType<typeof useTasks>);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("WorkScreen", () => {
  it("shows a tab for each open lane, named by its task, and the first lane's live terminal while none is named", async () => {
    show(null);
    const tabs = screen.getByRole("tablist", { name: t.lanes });
    expect(within(tabs).getAllByRole("tab")).toHaveLength(3);
    expect(within(tabs).getByRole("tab", { name: "#7 Add the work page" })).toHaveAttribute("aria-selected", "true");
    expect(within(tabs).getByRole("tab", { name: "#8 Fix login" })).toHaveAttribute("aria-selected", "false");
    expect(within(tabs).getByRole("tab", { name: "solo" })).toBeInTheDocument();
    expect(await liveScreen("ap-7-1")).toBeInTheDocument();
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: true });
  });

  it("asks for the lane of the tab selected", () => {
    const { onSelectLane } = show(null);
    fireEvent.click(screen.getByRole("tab", { name: "solo" }));
    expect(onSelectLane).toHaveBeenCalledWith("solo");
  });

  it("shows the selected lane's task beside its terminal, following the lane the address names", () => {
    const { showLane } = show("ap-8-1");
    const details = screen.getByRole("complementary", { name: en.details.sheet.title });
    expect(screen.getByRole("tab", { name: "#8 Fix login" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("region", { name: "Lane ap-8-1" })).toBeInTheDocument();
    expect(within(details).getByText("Fix login")).toBeInTheDocument();

    showLane("ap-7-1");
    expect(screen.getByRole("region", { name: "Lane ap-7-1" })).toBeInTheDocument();
    expect(within(details).getByText("Add the work page")).toBeInTheDocument();
    expect(within(details).queryByText("Fix login")).toBeNull();

    showLane("solo");
    expect(within(details).getByText(t.noTask)).toBeInTheDocument();

    // A closed lane gives way to the first open one.
    showLane("ap-9-1");
    expect(screen.getByRole("tab", { name: "#7 Add the work page" })).toHaveAttribute("aria-selected", "true");
    expect(within(details).getByText("Add the work page")).toBeInTheDocument();
  });

  it("keeps the tab of a lane claimed done, with its live terminal, until the lane closes", async () => {
    const claimed = lane("ap-8-1", { status: "done-claimed", task: 8 });
    const { showLane } = show("ap-8-1", { snapshot: snapshot([lane("ap-7-1", { task: 7 }), claimed]) });
    expect(screen.getByRole("tab", { name: "#8 Fix login" })).toHaveAttribute("aria-selected", "true");
    const view = screen.getByRole("region", { name: "Lane ap-8-1" });
    expect(within(view).getByText(en.app.machines.laneStatus["done-claimed"])).toBeInTheDocument();
    expect(await liveScreen("ap-8-1")).toBeInTheDocument();

    vi.mocked(useSupervisorStatus).mockReturnValue({
      snapshot: snapshot([lane("ap-7-1", { task: 7 }), { ...claimed, status: "closed" }]),
      error: null,
    });
    showLane("ap-8-1");
    expect(screen.queryByRole("tab", { name: "#8 Fix login" })).toBeNull();
    expect(screen.getByRole("tab", { name: "#7 Add the work page" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("region", { name: "Lane ap-8-1" })).toBeNull();
  });

  it("folds the details away and brings them back", () => {
    show("ap-7-1");
    fireEvent.click(screen.getByRole("button", { name: t.hideDetails }));
    expect(screen.queryByRole("complementary", { name: en.details.sheet.title })).toBeNull();
    expect(screen.getByRole("region", { name: "Lane ap-7-1" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: t.showDetails }));
    expect(screen.getByRole("complementary", { name: en.details.sheet.title })).toBeVisible();
    expect(screen.queryByRole("button", { name: t.showDetails })).toBeNull();
  });

  it("below lg shows the terminal or the task in the lane's room, keeping the task mounted behind the terminal", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === belowLg, addEventListener: () => {}, removeEventListener: () => {} }));
    show("ap-7-1");
    const terminalTab = screen.getByRole("tab", { name: en.details.lane.terminal });
    expect(terminalTab).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("complementary")).toBeNull();
    const details = screen.getByText("Add the work page");
    expect(details).not.toBeVisible();
    expect(await liveScreen("ap-7-1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: en.details.lane.taskTab }));
    expect(within(screen.getByRole("tabpanel", { name: en.details.lane.taskTab })).getByText("Add the work page")).toBe(details);
    expect(details).toBeVisible();
    // The terminal's watch closes while the task shows.
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).toBeNull();

    fireEvent.click(terminalTab);
    expect(await liveScreen("ap-7-1")).toBeInTheDocument();
    expect(details).not.toBeVisible();
  });

  it("waits for the first status, saying why it has not come", () => {
    show(null, { snapshot: null, error: "no connection" });
    expect(screen.getByText(en.settings.supervisorPanel.waiting)).toBeInTheDocument();
    expect(screen.getByText("no connection")).toHaveAttribute("role", "alert");
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("goes back to the agents list from beside the lane tabs", () => {
    const { onShowAgents, onSelectLane } = show(null);
    expect(screen.getByRole("region", { name: t.title })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.app.agents.title }));
    expect(onShowAgents).toHaveBeenCalled();
    expect(onSelectLane).not.toHaveBeenCalled();
  });

  it("goes back to the agents list while no lane is working", () => {
    const { onShowAgents } = show(null, { snapshot: snapshot([]) });
    expect(screen.getByRole("heading", { level: 2, name: t.title })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.app.agents.title }));
    expect(onShowAgents).toHaveBeenCalled();
  });

  it("says when no lane is working", () => {
    show(null, { snapshot: snapshot([lane("ap-9-1", { status: "closed", task: 9 })]) });
    expect(screen.getByText(t.emptyTitle)).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).toBeNull();
  });
});
