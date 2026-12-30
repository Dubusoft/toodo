import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactFlowProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TaskGraph } from "@/components/task-graph";
import { barHeight, rowHeight, rowsTop } from "@/components/timeline/geometry";
import { commands, type DependencyOutcome, type Task } from "@/lib/bindings";

vi.mock("@/lib/bindings", () => ({
  commands: {
    addDependency: vi.fn(),
    removeDependency: vi.fn(),
  },
}));

// jsdom cannot lay out the React Flow canvas, so a stand-in takes its place: it lists the edges
// with their selection, and the tests draw or select edges through the props it was given, the
// way a drag or a click on the canvas would.
let flow: ReactFlowProps;
vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  ReactFlow: (props: ReactFlowProps) => {
    flow = props;
    return (
      <ul aria-label="Edges">
        {props.edges?.map((edge) => (
          <li key={edge.id} aria-selected={edge.selected}>
            {edge.id}
          </li>
        ))}
      </ul>
    );
  },
}));

const mocked = vi.mocked(commands);

function task(id: number, dependsOn: number[] = []): Task {
  return {
    id,
    workspaceId: 1,
    taskType: "feat",
    title: `Task ${id}`,
    description: "",
    status: "planned",
    dependsOn,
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
  };
}

/**
 * Renders the timeline of `tasks` while a page of older tasks loads (`loadingPast`), or does not,
 * or none are left to load (left out); `setLoadingPast` renders it again as that changes.
 */
function renderGraph(tasks: Task[], selectedTaskId: number | null = null, loadingPast?: boolean) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const graph = (loading: boolean | undefined) => (
    <QueryClientProvider client={queryClient}>
      <TaskGraph
        tasks={tasks}
        allTasks={tasks}
        dimmed={new Set()}
        workspaceLabel={() => null}
        statusLabel={() => "Planned"}
        statusStyle={() => ""}
        ready={() => true}
        scale="day"
        onScaleChange={() => {}}
        selectedTaskId={selectedTaskId}
        onSelectedTaskChange={() => {}}
        loadingPast={loading}
        renderDetail={() => null}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(graph(loadingPast));
  return { setLoadingPast: (loading: boolean | undefined) => rerender(graph(loading)) };
}

/**
 * The status telling older tasks are loading. Each Astryx toggle button, such as the scale's,
 * announces its own state through a status inside it; this one is outside every button.
 */
function pastStatus(): HTMLElement | undefined {
  return screen.queryAllByRole("status").find((status) => status.closest("button") === null);
}

/** The spinner beside `status`, hidden from screen readers, which hear the status alone. */
function spinnerBeside(status: HTMLElement): Element | null {
  return status.parentElement!.querySelector('[aria-hidden="true"]');
}

/** The rows of the bars handed to React Flow, by task ID. */
function drawnRows(): Map<string, number> {
  return new Map(
    (flow.nodes ?? []).map((node) => [node.id, (node.position.y - rowsTop - (rowHeight - barHeight) / 2) / rowHeight]),
  );
}

/** Tasks 1 to `count`, with no dependencies but those given; task N takes row N - 1. */
function manyTasks(count: number, dependsOn: Record<number, number[]> = {}): Task[] {
  return Array.from({ length: count }, (_, index) => task(index + 1, dependsOn[index + 1]));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("TaskGraph", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("keeps an edge that failed to be removed selected, with its error", async () => {
    mocked.removeDependency.mockImplementation(async (_taskId, dependsOn) =>
      dependsOn === 1
        ? ({ status: "error", error: { kind: "rejected", code: "rejected", message: "task #3 is done" } } as never)
        : { status: "ok", data: null },
    );
    renderGraph([task(1), task(2), task(3, [1, 2])]);

    act(() =>
      flow.onEdgesChange?.([
        { type: "select", id: "1->3", selected: true },
        { type: "select", id: "2->3", selected: true },
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove #1 \u2192 #3, #2 \u2192 #3" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not remove #1 \u2192 #3: task #3 is done");
    expect(mocked.removeDependency).toHaveBeenCalledTimes(2);
    const edges = within(screen.getByRole("list", { name: "Edges" }));
    expect(edges.getByText("1->3")).toHaveAttribute("aria-selected", "true");
    expect(edges.getByText("2->3")).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("button", { name: "Remove #1 \u2192 #3" })).toBeInTheDocument();
  });

  it("asks to confirm each of two edges drawn in quick succession that would pause a task", async () => {
    const first = deferred<{ status: "ok"; data: DependencyOutcome }>();
    const second = deferred<{ status: "ok"; data: DependencyOutcome }>();
    mocked.addDependency.mockImplementation((taskId, _dependsOn, confirmPause) =>
      confirmPause ? Promise.resolve({ status: "ok", data: "added" }) : taskId === 3 ? first.promise : second.promise,
    );
    renderGraph([task(1), task(2), task(3), task(4)]);

    act(() => {
      flow.onConnect?.({ source: "1", target: "3", sourceHandle: null, targetHandle: null });
      flow.onConnect?.({ source: "2", target: "4", sourceHandle: null, targetHandle: null });
    });
    await act(async () => {
      first.resolve({ status: "ok", data: "confirm_pause" });
      second.resolve({ status: "ok", data: "confirm_pause" });
    });

    const firstConfirmation = screen.getByRole("group", { name: "Confirm prerequisite of #3" });
    fireEvent.click(within(firstConfirmation).getByRole("button", { name: "Pause and add" }));

    expect(await screen.findByRole("group", { name: "Confirm prerequisite of #4" })).toBeInTheDocument();
    expect(mocked.addDependency).toHaveBeenCalledWith(3, 1, true);
    expect(screen.queryByRole("group", { name: "Confirm prerequisite of #3" })).not.toBeInTheDocument();
  });

  it("hands React Flow only the bars of the rows near the opening view, and the last row", () => {
    renderGraph(manyTasks(300));

    const rows = drawnRows();
    // jsdom measures no height, so the band is the least one: four chunks of 20 rows.
    expect([...rows.values()].sort((a, b) => a - b)).toEqual([...Array.from({ length: 80 }, (_, row) => row), 299]);
    expect(rows.get("1")).toBe(0);
    expect(rows.get("300")).toBe(299);
  });

  it("keeps both ends of a line that crosses the band, however far off screen", () => {
    renderGraph(manyTasks(300, { 251: [1] }));

    const rows = drawnRows();
    expect(rows.get("1")).toBe(0);
    expect(rows.get("251")).toBe(250);
    expect(flow.edges?.map((edge) => edge.id)).toEqual(["1->251"]);
    expect(rows.has("200")).toBe(false);
  });

  it("always hands React Flow the selected bar and its neighbors", () => {
    renderGraph(manyTasks(300), 200);

    const rows = drawnRows();
    expect(rows.get("200")).toBe(199);
    expect(flow.nodes?.find((node) => node.id === "200")?.selected).toBe(true);
    expect(rows.has("199")).toBe(true);
    expect(rows.has("201")).toBe(true);
    expect(rows.has("150")).toBe(false);
  });

  it("shows a spinner beside the older tasks status only while a page of them loads", () => {
    const { setLoadingPast } = renderGraph(manyTasks(3), null, false);
    // Mounted, empty, while more can be loaded, so screen readers hear the next page start loading.
    const status = pastStatus()!;
    expect(status).toBeEmptyDOMElement();
    expect(spinnerBeside(status)).toBeNull();

    setLoadingPast(true);
    expect(status).toHaveTextContent("Loading older finished tasks...");
    expect(spinnerBeside(status)).toBeInTheDocument();

    setLoadingPast(false);
    expect(status).toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();
    expect(spinnerBeside(status)).toBeNull();
  });

  it("mounts no older tasks status while there are none to load", () => {
    const { setLoadingPast } = renderGraph(manyTasks(3));
    expect(pastStatus()).toBeUndefined();

    // The page loading turns out to be the last one.
    setLoadingPast(true);
    const status = pastStatus()!;
    const spinner = spinnerBeside(status);
    expect(spinner).toBeInTheDocument();
    setLoadingPast(undefined);
    expect(status).not.toBeInTheDocument();
    expect(spinner).not.toBeInTheDocument();
    expect(pastStatus()).toBeUndefined();
  });
});
