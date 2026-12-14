import { act, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import type { FitViewOptions } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LaneDag } from "@/components/lane-dag";
import type { SupervisorDagNode, SupervisorDagRun, SupervisorLaneTask } from "@/lib/supervisor-status";

function step(id: string, state: string, dependsOn: string[] = [], more: Partial<SupervisorDagNode> = {}): SupervisorDagNode {
  return { id, state, dependsOn, attempt: 1, ...more };
}

/** A run of two waves: a finished step, then one on its second attempt running beside one that failed. */
const shipping: SupervisorDagRun = {
  runId: "dag_2",
  name: "Ship the view",
  status: "running",
  createdAt: "2026-12-08T01:10:00.000Z",
  updatedAt: "2026-12-08T01:12:00.000Z",
  counts: { total: 3, pending: 0, running: 1, completed: 1, failed: 1 },
  nodes: [
    step("plan", "completed"),
    step("build", "running", ["plan"], { label: "Build the view", attempt: 2 }),
    step("lint", "failed", ["plan"], { error: "2 lint errors" }),
  ],
  waves: [["plan"], ["build", "lint"]],
};

const probe: SupervisorDagRun = {
  runId: "dag_1",
  name: "Probe",
  status: "completed",
  createdAt: "2026-12-08T01:06:13.112Z",
  updatedAt: "2026-12-08T01:06:43.464Z",
  completedAt: "2026-12-08T01:06:43.464Z",
  counts: { total: 2, completed: 2 },
  nodes: [step("a", "completed"), step("b", "completed", ["a"])],
  waves: [["a"], ["b"]],
};

/** A run of three waves: the first done, the second running, and the third waiting on it. */
const releasing: SupervisorDagRun = {
  runId: "dag_5",
  name: "Release",
  status: "running",
  createdAt: "2026-12-08T01:30:00.000Z",
  updatedAt: "2026-12-08T01:31:00.000Z",
  counts: { total: 4, pending: 1, running: 2, completed: 1 },
  nodes: [
    step("scan", "completed"),
    step("build-a", "running", ["scan"]),
    step("build-b", "running", ["scan"]),
    step("ship", "pending", ["build-a", "build-b"]),
  ],
  waves: [["scan"], ["build-a", "build-b"], ["ship"]],
};

/**
 * A run of three waves, the first done and the second and third running at once: a step starts once the steps it
 * depends on finish, and the third wave's step runs after a step of the second that has finished.
 */
const overlapping: SupervisorDagRun = {
  runId: "dag_7",
  name: "Overlap",
  status: "running",
  createdAt: "2026-12-08T01:50:00.000Z",
  updatedAt: "2026-12-08T01:51:00.000Z",
  counts: { total: 4, running: 2, completed: 2 },
  nodes: [
    step("scan", "completed"),
    step("f", "running", ["scan"]),
    step("g", "completed", ["scan"]),
    step("e", "running", ["g"]),
  ],
  waves: [["scan"], ["f", "g"], ["e"]],
};

/** A run of a single wave of `count` steps, none of them started yet. */
function fanOut(count: number): SupervisorDagRun {
  const ids = Array.from({ length: count }, (_, index) => `check-${index + 1}`);
  return {
    runId: `dag_fan_${count}`,
    name: `Fan out to ${count}`,
    status: "running",
    createdAt: "2026-12-08T01:20:00.000Z",
    updatedAt: "2026-12-08T01:20:00.000Z",
    counts: { total: count, pending: count },
    nodes: ids.map((id) => step(id, "pending")),
    waves: [ids],
  };
}

/** The box the graph draws for the step named `name`. */
const box = (name: string) => screen.getByText(name).closest<HTMLElement>("[data-state]");

/** Where React Flow places the node `element` is drawn in, and the node's size, in pixels at zoom 1. */
function placed(element: Element) {
  const node = element.closest<HTMLElement>(".react-flow__node")!;
  const [, x, y] = /translate\((-?[\d.]+)px, ?(-?[\d.]+)px\)/.exec(node.style.transform)!;
  return { x: Number(x), y: Number(y), width: Number.parseFloat(node.style.width), height: Number.parseFloat(node.style.height) };
}

/**
 * Gives every element, the graph's panel among them, `width` pixels of width, which jsdom, laying nothing out, leaves
 * at none: the graph's grids are as many boxes wide as that width reads.
 */
const panelWidth = (width: number) => vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);

/** Where React Flow places the node of the box of run `run`, and its size. */
const runBox = (run: number) => placed(document.querySelector(`[data-run="${run}"]`)!);

/** What the screen reader's list of the run named `run` says of each of its steps. */
const stepsOf = (run: string) =>
  within(screen.getByRole("list", { name: `Steps of ${run}` }))
    .getAllByRole("listitem")
    .map((item) => item.textContent);

/**
 * The height, in pixels, of the panel the graph is drawn in: the first child of the body that follows the heading's
 * line. The heading is plain text, not a toggle.
 */
function panelHeight(): number {
  const heading = screen.getByRole("heading", { name: "Workflow" });
  expect(screen.queryByRole("button", { name: "Workflow" })).not.toBeInTheDocument();
  const panel = heading.parentElement!.parentElement!.nextElementSibling!.firstElementChild as HTMLElement;
  return Number.parseFloat(panel.style.height);
}

/** A run of `count` waves of one step each: the first `done` completed, the next running, the rest waiting. */
function chain(count: number, done: number): SupervisorDagRun {
  const ids = Array.from({ length: count }, (_, index) => `s${index + 1}`);
  return {
    runId: `dag_chain_${count}`,
    name: `Chain of ${count}`,
    status: "running",
    createdAt: "2026-12-08T01:40:00.000Z",
    updatedAt: "2026-12-08T01:40:00.000Z",
    counts: { total: count, completed: done, running: 1, pending: count - done - 1 },
    nodes: ids.map((id, index) => step(id, index < done ? "completed" : index === done ? "running" : "pending", index > 0 ? [ids[index - 1]] : [])),
    waves: ids.map((id) => [id]),
  };
}

/** The line the Workflow heading starts: the name, status, and progress of the run in focus. */
const header = () => within(screen.getByRole("heading", { name: "Workflow" }).parentElement!);

/** What the graph asked React Flow to fit: its first fit, as the `fitViewOptions` it was drawn with, and each later fit. */
const fits = vi.hoisted(() => ({ first: [] as FitViewOptions[], later: [] as FitViewOptions[] }));

/** A fit as the graph asks for it: to `nodes`, or the whole graph, with a margin, within a zoom of 0.5 to 1. */
const fitTo = (nodes?: { id: string }[]) => ({ padding: 0.1, nodes, minZoom: 0.5, maxZoom: 1 });

/** The scale React Flow draws the graph at. */
const zoomOf = () => Number(/scale\(([\d.]+)\)/.exec(document.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform)![1]);

/**
 * Drags the mouse `dx` pixels across `pane`, and lets the moment after it pass. React Flow follows a drag on the window
 * its press came from (`view`), which jsdom takes from no test's event, so it is set on each; and it swallows the
 * page's clicks after a drag until a timer of no delay runs, which would swallow the clicks of the tests that follow.
 */
function drag(pane: Element, dx: number) {
  const view = document.defaultView!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const [target, type, clientX] of [[pane, "mouseDown", 0], [view, "mouseMove", dx], [view, "mouseUp", dx]] as const) {
      const event = createEvent[type](target, { clientX });
      Object.defineProperty(event, "view", { value: view });
      fireEvent(target, event);
    }
    vi.runOnlyPendingTimers();
  } finally {
    vi.useRealTimers();
  }
}

// jsdom cannot pan or zoom, so the viewport is not drawn: the tests read what the graph asks React Flow for instead.
vi.mock("@xyflow/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@xyflow/react")>();
  return {
    ...actual,
    ReactFlow: (props: React.ComponentProps<typeof actual.ReactFlow>) => {
      fits.first.push(props.fitViewOptions ?? {});
      return <actual.ReactFlow {...props} />;
    },
    useReactFlow: () => {
      const flow = actual.useReactFlow();
      return {
        ...flow,
        fitView: (options?: FitViewOptions) => {
          fits.later.push(options ?? {});
          return flow.fitView(options);
        },
      };
    },
  };
});

describe("LaneDag", () => {
  afterEach(() => {
    fits.first.length = 0;
    fits.later.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it("draws the newest run's steps wave by wave with their states, and says the run's status and progress", () => {
    render(<LaneDag dag={{ at: Date.now() - 12_000, runs: [probe, shipping] }} />);

    expect(header().getByText("Ship the view")).toBeInTheDocument();
    expect(header().getByText("Running")).toBeInTheDocument();
    expect(header().getByText("1/3 done")).toBeInTheDocument();
    expect(screen.getByText("Reported 12 s ago")).toBeInTheDocument();
    expect(box("plan")).toHaveAttribute("data-state", "completed");
    expect(box("Build the view")).toHaveAttribute("data-state", "running");
    expect(box("Build the view")).toHaveTextContent("Running · Attempt 2");
    expect(box("lint")).toHaveAttribute("data-state", "failed");
    expect(box("lint")).toHaveAttribute("title", "lint\nFailed\nafter plan\n2 lint errors");
    expect(stepsOf("Ship the view")).toEqual([
      "plan: Completed",
      "Build the view: Running · Attempt 2, after plan",
      "lint: Failed, after plan, 2 lint errors",
    ]);
  });

  it("draws every run in a box of its own, and keeps the line above the graph on the run that is running", () => {
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [probe, shipping] }} />);

    expect(stepsOf("Probe")).toEqual(["a: Completed", "b: Completed, after a"]);
    expect(stepsOf("Ship the view")).toHaveLength(3);
    expect(box("a")).toBeVisible();
    expect(box("Build the view")).toBeVisible();
    expect(document.querySelector('[data-run="0"]')).toHaveTextContent("Probe");
    expect(document.querySelector('[data-run="1"]')).toHaveTextContent("Ship the view");

    const reprobe = { ...probe, runId: "dag_6", name: "Probe again" };
    rerender(<LaneDag dag={{ at: Date.now(), runs: [shipping, reprobe] }} />);

    expect(header().getByText("Ship the view")).toBeInTheDocument();
    expect(header().getByText("1/3 done")).toBeInTheDocument();
  });

  it("wraps each run's label in its box and starts that run's waves below its own label", () => {
    const named = (runId: string, name: string): SupervisorDagRun => ({ ...fanOut(1), runId, name });
    const long = "Keep a closed lane's last workflow graph";
    /** How far below the top of run `run`'s box the band of its first wave starts. */
    const waveTop = (run: number) => placed(screen.getAllByText("Wave 1 · 0/1")[run]).y - runBox(run).y;
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [named("dag_a", "Probe")] }} />);

    // A label of one line keeps its row 20 pixels tall below the box's inset, and the wave's label sits 8 pixels into
    // its band.
    expect(waveTop(0)).toBe(8 + 20);
    expect(screen.getByText("Wave 1 · 0/1")).toHaveStyle({ top: "8px", left: "8px" });

    rerender(<LaneDag dag={{ at: Date.now(), runs: [named("dag_a", "Probe"), named("dag_b", long)] }} />);

    expect(within(document.querySelector<HTMLElement>('[data-run="1"]')!).getByText(long)).not.toHaveClass("truncate");
    // The long name wraps its label to two lines in a box a box wide, by the estimate jsdom falls back to: its run's
    // waves start a line lower, and the other run's, in a box of its own above it, where they did.
    expect([waveTop(0), waveTop(1)]).toEqual([28, 28 + 16]);
    expect(runBox(1).width).toBe(runBox(0).width);
  });

  it("draws a run omo still calls failed by its steps once its failed step was revived", () => {
    // omo keeps the run failed after `send` revives its failed step, and the step skipped for the failure stays skipped.
    const revived: SupervisorDagRun = {
      runId: "dag_9",
      name: "Export",
      status: "failed",
      createdAt: "2026-12-08T02:10:00.000Z",
      updatedAt: "2026-12-08T02:40:00.000Z",
      completedAt: "2026-12-08T02:20:00.000Z",
      counts: { total: 3, running: 1, completed: 1, failed: 0, cancelled: 0, skipped: 1 },
      nodes: [step("build", "completed"), step("test", "running", ["build"]), step("integrate", "skipped", ["test"])],
      waves: [["build"], ["test"], ["integrate"]],
    };
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [probe, revived] }} />);

    expect(header().getByText("Export")).toBeInTheDocument();
    expect(header().getByText("Running")).toBeInTheDocument();
    expect(document.querySelector('[data-current="true"]')).toHaveAttribute("data-wave", "1");

    const settled = {
      ...revived,
      counts: { ...revived.counts, running: 0, completed: 2 },
      nodes: [step("build", "completed"), step("test", "completed", ["build"]), step("integrate", "skipped", ["test"])],
    };
    rerender(<LaneDag dag={{ at: Date.now(), runs: [probe, settled] }} />);

    expect(header().getByText("Completed")).toBeInTheDocument();
    expect(header().getByText("2/3 done")).toBeInTheDocument();
    expect(document.querySelector('[data-run="1"]')).toHaveTextContent("Export Completed 2/3 done");
    expect(box("integrate")).toHaveAttribute("data-state", "skipped");

    rerender(<LaneDag dag={{ at: Date.now(), runs: [probe, { ...settled, counts: { ...settled.counts, failed: 1, completed: 1 } }] }} />);

    expect(header().getByText("Failed")).toBeInTheDocument();
  });

  it("labels each wave's column with its completed steps and sets apart the wave a running run is at", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [releasing] }} />);

    expect(screen.getByText("Wave 2 of 3")).toBeInTheDocument();
    const current = document.querySelectorAll('[data-current="true"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("data-wave", "1");
    expect(screen.getByText("Wave 1 · 1/1")).toHaveAttribute("data-wave", "0");
    expect(screen.getByText("Wave 2 · 0/2")).toHaveAttribute("data-wave", "1");
    expect(screen.getByText("Wave 3 · 0/1")).toHaveAttribute("data-wave", "2");
  });

  it("sets apart every wave with a running step, since a step starts once the steps it depends on finish", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [overlapping] }} />);

    expect(header().getByText("Waves 2, 3 of 3")).toBeInTheDocument();
    const current = document.querySelectorAll('[data-current="true"]');
    expect(Array.from(current, (label) => label.getAttribute("data-wave"))).toEqual(["1", "2"]);
    expect(screen.getByText("Wave 2 · 1/2")).toHaveAttribute("data-wave", "1");
    expect(screen.getByText("Wave 3 · 0/1")).toHaveAttribute("data-wave", "2");
  });

  it("marks a wave whose steps have all settled as done and dims its steps while the run goes on", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [overlapping] }} />);

    expect(screen.getByText("Wave 1 · 1/1")).toHaveAttribute("data-done", "true");
    expect(box("scan")).toHaveClass("opacity-60");
    expect(screen.getByText("Wave 2 · 1/2")).not.toHaveAttribute("data-done");
    expect(box("g")).not.toHaveClass("opacity-60");
  });

  it("sets apart no wave of a run that has ended, nor dims its steps", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [probe] }} />);

    expect(screen.queryByText(/^Waves? [\d, ]+ of \d+$/)).not.toBeInTheDocument();
    expect(document.querySelector("[data-current]")).toBeNull();
    expect(screen.getByText("Wave 2 · 1/1")).toHaveAttribute("data-wave", "1");
    expect(box("b")).not.toHaveClass("opacity-60");
  });

  it("stacks each run's waves top to bottom, 40 pixels apart, each wave's steps right below its label", () => {
    const tidying = { ...releasing, nodes: [...releasing.nodes, step("tidy", "pending")] };
    render(<LaneDag dag={{ at: Date.now(), runs: [tidying, fanOut(5)] }} />);
    const bands = ["Wave 1 · 1/1", "Wave 2 · 0/2", "Wave 3 · 0/1"].map((label) => placed(screen.getByText(label)));

    // Each wave's band starts 40 pixels below the one above it ends, and its first step 28 pixels into it, below its
    // label's row; a run's first band starts below the run's label row of 28 pixels.
    expect(bands[0].y - runBox(0).y).toBe(28);
    expect([bands[1].y - (bands[0].y + bands[0].height), bands[2].y - (bands[1].y + bands[1].height)]).toEqual([40, 40]);
    expect(["scan", "build-a", "ship"].map((name, x) => placed(box(name)!).y - bands[x].y)).toEqual([28, 28, 28]);
    // In a panel of no width a row holds one box: the second wave's second step sits a row below its first.
    expect(placed(box("build-b")!).y - placed(box("build-a")!).y).toBe(76 + 12);
    // The steps no wave names take a last band without a label, 40 pixels below the last wave's, inset 8 pixels.
    expect(placed(box("tidy")!).y - (bands[2].y + bands[2].height)).toBe(40 + 8);
    // The next run's box starts 40 pixels below this one's, with its waves laid out the same way.
    expect(runBox(1).y - (runBox(0).y + runBox(0).height)).toBe(40);
    expect(placed(box("check-1")!).y - runBox(1).y).toBe(28 + 28);
    expect(["scan", "build-a", "build-b", "ship", "tidy", "check-1"].map((name) => placed(box(name)!).y)).toEqual([
      56, 208, 296, 448, 580, 768,
    ]);
  });

  it("lays a wave's steps out left to right, wrapping to the next row once a row holds as many boxes as the panel reads", () => {
    const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
    const fanned: SupervisorDagRun = {
      ...releasing,
      nodes: [step("scan", "completed"), ...[...ids("f", 5), ...ids("e", 11)].map((id) => step(id, "pending", ["scan"]))],
      waves: [["scan"], ids("f", 5), ids("e", 11)],
    };
    /** Where the steps named `names` sit in their wave's grid: the box column and row of each, from the first's. */
    const cells = (names: string[]) => {
      const boxes = names.map((name) => placed(box(name)!));
      return boxes.map(({ x, y }) => [(x - boxes[0].x) / (256 + 12), (y - boxes[0].y) / (76 + 12)]);
    };
    const first = render(<LaneDag dag={{ at: Date.now(), runs: [fanned] }} />);

    // Before the panel's width is known a row holds one box.
    expect(cells(ids("f", 5))).toEqual([[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]]);
    first.unmount();

    // A panel 560 pixels wide reads two boxes side by side: five steps fill two columns and three rows in the wave's
    // order.
    panelWidth(560);
    const second = render(<LaneDag dag={{ at: Date.now(), runs: [fanned] }} />);

    expect(cells(ids("f", 5))).toEqual([[0, 0], [1, 0], [0, 1], [1, 1], [0, 2]]);
    expect(cells(ids("e", 11)).at(-1)).toEqual([0, 5]);
    second.unmount();

    // However wide the panel, a row holds at most four boxes.
    panelWidth(2000);
    render(<LaneDag dag={{ at: Date.now(), runs: [fanned] }} />);

    expect(cells(ids("f", 5))).toEqual([[0, 0], [1, 0], [2, 0], [3, 0], [0, 1]]);
    expect(cells(ids("e", 11))).toEqual([
      [0, 0], [1, 0], [2, 0], [3, 0],
      [0, 1], [1, 1], [2, 1], [3, 1],
      [0, 2], [1, 2], [2, 2],
    ]);
    // The run's box is as wide as its widest grid and the room around it, and every wave's band spans the box inside
    // its inset, the wave of one step too, its one box at the band's start.
    const run = runBox(0);
    expect(run.width).toBe(2 * (8 + 8) + 4 * 256 + 3 * 12);
    for (const label of ["Wave 1 · 1/1", "Wave 2 · 0/5", "Wave 3 · 0/11"]) {
      expect(placed(screen.getByText(label))).toMatchObject({ x: run.x + 8, width: run.width - 2 * 8 });
    }
    expect(placed(box("scan")!).x).toBe(run.x + 8 + 8);
    // The run's box ends below the last wave's last row and the room around it.
    expect(run.y + run.height).toBe(placed(box("e9")!).y + 76 + 8 + 8);
  });

  it("joins no two steps with a line, and draws one thin arrow at each boundary between two waves of a run, none between runs", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [probe, releasing] }} />);

    expect(document.querySelectorAll(".react-flow__edge")).toHaveLength(0);
    // Runs of two waves and of three: one arrow and two, none before a run's first wave nor between the runs' boxes,
    // each titled with the wave the one it leads to runs after.
    const arrows = Array.from(document.querySelectorAll<HTMLElement>("[data-wave-order]"));
    expect(arrows.map((arrow) => [arrow.dataset.waveOrder, arrow.title])).toEqual([
      ["1", "After wave 1"],
      ["1", "After wave 1"],
      ["2", "After wave 2"],
    ]);
    for (const arrow of arrows) expect(arrow.querySelector("svg")).toHaveAttribute("stroke-width", "1.5");
    // The last arrow sits in the middle of the gap between the second wave's band and the third's, above the third
    // wave's band and in line with its label's start.
    const [second, third] = ["Wave 2 · 0/2", "Wave 3 · 0/1"].map((label) => placed(screen.getByText(label)));
    expect(arrows[2].closest(".react-flow__node")).toBe(screen.getByText("Wave 3 · 0/1").closest(".react-flow__node"));
    expect(arrows[2]).toHaveStyle({
      left: screen.getByText("Wave 3 · 0/1").style.left,
      top: `${-(third.y - (second.y + second.height)) / 2}px`,
    });
  });

  it("sizes the graph's panel to the graph: a run below it gets a taller panel, up to 480 pixels", () => {
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [shipping] }} />);
    const oneRun = panelHeight();

    rerender(<LaneDag dag={{ at: Date.now(), runs: [shipping, fanOut(6)] }} />);
    const sixSteps = panelHeight();

    // A row holds one box in a panel of no width: forty steps take forty rows, more than the panel's most height holds.
    rerender(<LaneDag dag={{ at: Date.now(), runs: [shipping, fanOut(6), fanOut(40)] }} />);

    expect(sixSteps).toBeGreaterThan(oneRun);
    expect(panelHeight()).toBe(480);
  });

  it("groups buttons that zoom the graph in and out and fit it, outside the drawing a screen reader skips", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [shipping] }} />);
    const zoom = screen.getByRole("group", { name: "Zoom" });

    for (const name of ["Zoom in", "Zoom out", "Fit to view"]) expect(within(zoom).getByRole("button", { name })).toBeEnabled();
    expect(zoom.closest("[aria-hidden]")).toBeNull();
  });

  it("holds the zoom the user chose with the buttons through the lane's updates, until they fit the view again", () => {
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [chain(4, 1)] }} />);
    const fitted = fits.later.length;

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    rerender(<LaneDag dag={{ at: Date.now(), runs: [chain(4, 2)] }} />);

    // The run moved on a step, which fits the view again unless the user zoomed it.
    expect(fits.later).toHaveLength(fitted);

    fireEvent.click(screen.getByRole("button", { name: "Fit to view" }));
    rerender(<LaneDag dag={{ at: Date.now(), runs: [chain(4, 3)] }} />);

    // The button's fit, and the next step's.
    expect(fits.later).toHaveLength(fitted + 2);
  });

  it("holds a zoom the user pinched to as well, but not a pan", () => {
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [chain(4, 1)] }} />);
    const pane = document.querySelector(".react-flow__pane")!;
    const fitted = fits.later.length;
    const zoom = zoomOf();

    drag(pane, 50);
    rerender(<LaneDag dag={{ at: Date.now(), runs: [chain(4, 2)] }} />);

    // The drag panned the view at its zoom, and the next step fit it again.
    expect(zoomOf()).toBe(zoom);
    expect(fits.later).toHaveLength(fitted + 1);

    // A trackpad's pinch arrives as the wheel with Ctrl held.
    fireEvent.wheel(pane, { ctrlKey: true, deltaY: -50 });
    rerender(<LaneDag dag={{ at: Date.now(), runs: [chain(4, 3)] }} />);

    expect(zoomOf()).toBeGreaterThan(zoom);
    expect(fits.later).toHaveLength(fitted + 1);
  });

  describe("in a 375 pixel panel", () => {
    // jsdom lays nothing out: give the panel the width of a phone.
    const narrow = () => panelWidth(375);

    it("fits the wave the run is at when the graph is too tall for the panel, and follows the run to its next wave", () => {
      narrow();
      const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [chain(8, 5)] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo([{ id: "wave:0:5" }]));

      rerender(<LaneDag dag={{ at: Date.now(), runs: [chain(8, 6)] }} />);

      expect(fits.later.at(-1)).toMatchObject(fitTo([{ id: "wave:0:6" }]));
    });

    it("fits every wave the run in focus is working on", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [probe, overlapping] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo([{ id: "wave:1:1" }, { id: "wave:1:2" }]));
    });

    it("fits the whole graph when it fits the panel", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [chain(2, 1)] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo());
    });

    it("fits the newest run's box when no run is running or paused and the graph is too tall for the panel", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [probe, { ...probe, runId: "dag_6" }, { ...probe, runId: "dag_7" }] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo([{ id: "run:2" }]));
    });

    it("keeps the wave the run is at in focus above the lane's subagents", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [chain(8, 5)], tasks: [{ id: "st_1", state: "running" }] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo([{ id: "wave:0:5" }]));
    });

    it("fits the subagents' box when the lane has no runs and the graph is too tall for the panel", () => {
      narrow();
      const tasks = Array.from({ length: 12 }, (_, index) => ({ id: `st_${index + 1}`, state: "running" }));
      render(<LaneDag dag={{ at: Date.now(), runs: [], tasks }} />);

      expect(fits.first.at(-1)).toEqual(fitTo([{ id: "subagents" }]));
    });

    it("fits the wave the run is at again when the fit button is pressed", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [chain(8, 5)] }} />);
      const fitted = fits.later.length;

      fireEvent.click(screen.getByRole("button", { name: "Fit to view" }));

      expect(fits.later).toHaveLength(fitted + 1);
      expect(fits.later.at(-1)).toMatchObject(fitTo([{ id: "wave:0:5" }]));
    });
  });

  describe("each step's runner, time, and output", () => {
    // The steps' run and wait times count to this time, and the clock moves only when a test moves it.
    const now = Date.parse("2026-12-08T02:00:00.000Z");
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      vi.setSystemTime(now);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /**
     * A run of three waves: a step that ran, then two running, one routed to a category, which says how far it has got,
     * and one given an agent, and a step waiting on both.
     */
    const polishing: SupervisorDagRun = {
      runId: "dag_8",
      name: "Polish",
      status: "running",
      createdAt: "2026-12-08T00:40:00.000Z",
      updatedAt: "2026-12-08T01:59:30.000Z",
      counts: { total: 4, pending: 1, running: 2, completed: 1 },
      nodes: [
        step("plan", "completed", [], {
          startedAt: "2026-12-08T00:41:00.000Z",
          completedAt: "2026-12-08T01:46:30.000Z",
          category: "quick",
          output: "Wrote the plan",
        }),
        step("build", "running", ["plan"], {
          label: "Build the view",
          startedAt: "2026-12-08T01:40:17.000Z",
          category: "visual-engineering",
          model: "anthropic/claude-opus-4-5",
          output: "Rendering the step boxes",
          turns: 24,
          toolCalls: 70,
          costUsd: 1.234,
        }),
        step("survey", "running", ["plan"], { startedAt: "2026-12-08T01:59:18.000Z", agent: "explore", model: "openai/gpt-5.2" }),
        step("ship", "pending", ["build", "survey"], { createdAt: "2026-12-08T01:56:55.000Z" }),
      ],
      waves: [["plan"], ["build", "survey"], ["ship"]],
    };

    it("says what runs a running step, how far it has got, how long it has run, and its latest output, each on its own", () => {
      render(<LaneDag dag={{ at: now, runs: [polishing] }} />);
      const build = box("Build the view")!;

      expect(build).toHaveTextContent("Running · 19m 43s");
      expect(within(build).getByText("24 turns · 70 tools · $1.23")).toBeInTheDocument();
      // The category shows once, by its name alone, and the model apart from it.
      expect(within(build).getByText("visual-engineering")).toBeInTheDocument();
      expect(build.textContent!.match(/visual-engineering/g)).toHaveLength(1);
      expect(build).not.toHaveTextContent("category:");
      expect(within(build).getByText("anthropic/claude-opus-4-5")).toBeInTheDocument();
      expect(within(build).getByText("Rendering the step boxes")).toBeInTheDocument();
      expect(build).toHaveAttribute(
        "title",
        "Build the view\nRunning · 19m 43s\ncategory:visual-engineering · anthropic/claude-opus-4-5\n24 turns · 70 tools · $1.23\nafter plan\nRendering the step boxes",
      );
      expect(box("survey")).toHaveTextContent("Running · 42s");
      expect(within(box("survey")!).getByText("explore")).toBeInTheDocument();
      expect(within(box("survey")!).getByText("openai/gpt-5.2")).toBeInTheDocument();
      expect(stepsOf("Polish").slice(1, 3)).toEqual([
        "Build the view: Running · 19m 43s, category:visual-engineering · anthropic/claude-opus-4-5, 24 turns · 70 tools · $1.23, after plan, Rendering the step boxes",
        "survey: Running · 42s, explore · openai/gpt-5.2, after plan",
      ]);
    });

    it("says a step's turns, tool calls, and cost as far as omo has said them, and a cost under a cent as such", () => {
      const counting: SupervisorDagRun = {
        ...polishing,
        nodes: [
          step("plan", "completed", [], { turns: 1, toolCalls: 1, costUsd: 0.004 }),
          step("build", "running", ["plan"], { toolCalls: 3 }),
          step("survey", "running", ["plan"], { costUsd: 0 }),
          step("ship", "pending", ["build", "survey"]),
        ],
      };
      render(<LaneDag dag={{ at: now, runs: [counting] }} />);

      expect(within(box("plan")!).getByText("1 turn · 1 tool · <$0.01")).toBeInTheDocument();
      expect(within(box("build")!).getByText("3 tools")).toBeInTheDocument();
      expect(within(box("survey")!).getByText("$0.00")).toBeInTheDocument();
      expect(box("ship")).toHaveTextContent(/^shipPending$/);
    });

    it("counts the steps' times on as the clock ticks, without fitting the view again", () => {
      render(<LaneDag dag={{ at: now, runs: [polishing] }} />);
      const fitted = fits.later.length;

      act(() => {
        vi.advanceTimersByTime(5_000);
      });

      expect(box("Build the view")).toHaveTextContent("Running · 19m 48s");
      expect(box("ship")).toHaveTextContent("Pending · waiting 3m 10s");
      expect(fits.later).toHaveLength(fitted);
    });

    it("says how long a step that ran took", () => {
      render(<LaneDag dag={{ at: now, runs: [polishing] }} />);

      expect(box("plan")).toHaveTextContent("Completed · 1h 5m");
      expect(stepsOf("Polish")[0]).toBe("plan: Completed · 1h 5m, category:quick, Wrote the plan");
    });

    it("says how long a step yet to start has waited", () => {
      render(<LaneDag dag={{ at: now, runs: [polishing] }} />);

      expect(box("ship")).toHaveTextContent(/^shipPending · waiting 3m 5s$/);
      expect(box("ship")).toHaveAttribute("title", "ship\nPending · waiting 3m 5s\nafter Build the view, survey");
      expect(stepsOf("Polish")[3]).toBe("ship: Pending · waiting 3m 5s, after Build the view, survey");
    });

    /** The height, in pixels, React Flow gives the node of the step box named `name`. */
    const nodeHeight = (name: string) => Number.parseFloat(box(name)!.closest<HTMLElement>(".react-flow__node")!.style.height);

    /** `shipping` with what omo said of its `build` step, `more`. */
    const building = (more: Partial<SupervisorDagNode>): SupervisorDagRun => ({
      ...shipping,
      nodes: [step("plan", "completed"), step("build", "running", ["plan"], more), step("lint", "failed", ["plan"])],
    });

    /** Measures text on a canvas whose every character is as many pixels wide as `width` says when asked. */
    const canvasOf = (width: () => number) =>
      vi.stubGlobal(
        "OffscreenCanvas",
        class {
          getContext() {
            return { font: "", measureText: (text: string) => ({ width: width() * text.length }) };
          }
        },
      );

    it("makes every step box as tall as the step with the most to say needs, its output at most two lines, and keeps 76 pixels for short ones", () => {
      const output = "Rendering the step boxes with their runner and the latest line of output cut to two lines ".repeat(2).slice(0, 160);
      const wordy: SupervisorDagRun = {
        ...shipping,
        nodes: [
          step("plan", "completed"),
          step("build", "running", ["plan"], {
            category: "unspecified-high",
            model: "anthropic/claude-opus-4-5",
            output,
          }),
          step("lint", "failed", ["plan"], { error: "2 lint errors" }),
        ],
      };
      const { unmount } = render(<LaneDag dag={{ at: now, runs: [wordy] }} />);

      expect(output).toHaveLength(160);
      expect(nodeHeight("build")).toBeGreaterThan(76);
      // Its name, state line, chip, and model take four lines and its output two, whatever the output's length.
      expect(nodeHeight("build")).toBe(6 * 16 + 9 + 12);
      expect(nodeHeight("plan")).toBe(nodeHeight("build"));
      expect(nodeHeight("lint")).toBe(nodeHeight("build"));
      unmount();

      const terse: SupervisorDagRun = {
        ...shipping,
        nodes: [
          step("plan", "completed", [], { output: "Done" }),
          step("build", "running", ["plan"], { agent: "explore", model: "openai/gpt-5.2" }),
          step("lint", "failed", ["plan"]),
        ],
      };
      const short = render(<LaneDag dag={{ at: now, runs: [terse] }} />);

      for (const name of ["plan", "build", "lint"]) expect(nodeHeight(name)).toBe(76);
      short.unmount();

      // The rule above an output takes room of its own: five lines, the output's among them, need more than five lines
      // of 16 pixels and the box's 12.
      const ruled: SupervisorDagRun = {
        ...shipping,
        nodes: [
          step("plan", "completed"),
          step("build", "running", ["plan"], { agent: "explore", model: "openai/gpt-5.2", output: "Building" }),
          step("lint", "failed", ["plan"]),
        ],
      };
      render(<LaneDag dag={{ at: now, runs: [ruled] }} />);

      expect(nodeHeight("build")).toBeGreaterThan(5 * 16 + 12);
    });

    it("wraps a long name and model in full, the model on lines of its own below its chip, and makes the box as tall", () => {
      const label = "Keep a closed lane's last workflow graph on its task";
      const model = "anthropic-subscription/claude-opus-4-5-20251101";
      render(<LaneDag dag={{ at: now, runs: [building({ label, category: "unspecified-high", model })] }} />);
      const build = box(label)!;

      for (const text of [label, "unspecified-high", model]) {
        expect(within(build).getByText(text)).not.toHaveClass("truncate");
        expect(within(build).getByText(text).parentElement).toBe(build);
      }
      // Two lines of name, the state line, the chip, and two lines of model, by the estimate jsdom falls back to.
      expect(nodeHeight(label)).toBe(6 * 16 + 12);
    });

    it("measures the text on a canvas where there is one, wrapped at its spaces, a word wider than a line broken anywhere", () => {
      // A line of a box, 238 pixels less 1 of slack, holds 39 characters 6 pixels wide.
      canvasOf(() => 6);
      const words = ["a", "b"].map((char) => char.repeat(20)).join(" ");
      const { unmount } = render(<LaneDag dag={{ at: now, runs: [building({ output: words })] }} />);

      // Two words of 20 characters and the space between them are wider than a line, so each word takes a line of its
      // own: two, where the estimate by characters would give the output one.
      expect(nodeHeight("build")).toBe(4 * 16 + 9 + 12);
      unmount();

      render(<LaneDag dag={{ at: now, runs: [building({ model: "z".repeat(100) })] }} />);

      // A model of 100 characters breaks after every 39: three lines, where the estimate would give it four.
      expect(nodeHeight("build")).toBe(5 * 16 + 12);
    });

    it("reserves two lines for a long output, however many lines it measures, and cuts it there with an ellipsis", () => {
      // A line holds 39 characters, so 200 of them take six lines.
      canvasOf(() => 6);
      const output = "word ".repeat(40).trim();
      render(<LaneDag dag={{ at: now, runs: [building({ output })] }} />);

      expect(nodeHeight("build")).toBe(4 * 16 + 9 + 12);
      const span = within(box("build")!).getByText(output);
      expect(span.style.display).toBe("-webkit-box");
      expect(span.style.webkitLineClamp).toBe("2");
      expect(box("build")).toHaveAttribute("title", expect.stringContaining(output));
    });

    it("lays the graph out again once the document's fonts have loaded", () => {
      // Text is measured in a fallback 4 pixels a character wide until the app's font, 6 pixels wide, has loaded.
      let loaded = false;
      canvasOf(() => (loaded ? 6 : 4));
      const fonts = Object.assign(new EventTarget(), { ready: new Promise<never>(() => {}) });
      Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
      onTestFinished(() => {
        Reflect.deleteProperty(document, "fonts");
      });
      render(<LaneDag dag={{ at: now, runs: [building({ output: "x".repeat(50) })] }} />);

      expect(nodeHeight("build")).toBe(76);

      loaded = true;
      act(() => {
        fonts.dispatchEvent(new Event("loadingdone"));
      });

      // The output, 200 pixels in the fallback, is 300 in the app's font and takes two lines.
      expect(nodeHeight("build")).toBe(4 * 16 + 9 + 12);
    });

    it("draws a step without a runner, times, or output in its two lines, as before", () => {
      render(<LaneDag dag={{ at: now, runs: [shipping] }} />);

      expect(box("plan")).toHaveTextContent(/^planCompleted$/);
      expect(box("plan")).toHaveAttribute("title", "plan\nCompleted");
      expect(box("Build the view")).toHaveTextContent(/^Build the viewRunning · Attempt 2$/);
      expect(stepsOf("Ship the view")[0]).toBe("plan: Completed");
    });
  });

  describe("the subagents its omo spawned outside its runs", () => {
    // The subagents' run and wait times count to this time, and the clock moves only when a test moves it.
    const now = Date.parse("2026-12-08T02:00:00.000Z");
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      vi.setSystemTime(now);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A subagent omo reports in `state`, with what else it said of it, `more`. */
    const task = (id: string, state: string, more: Partial<SupervisorLaneTask> = {}): SupervisorLaneTask => ({ id, state, ...more });

    /** Four subagents, oldest first: one that ran, one running, one that failed, and one yet to start. */
    const tasks = [
      task("st_1", "completed", {
        label: "Survey the code",
        startedAt: "2026-12-08T01:00:00.000Z",
        completedAt: "2026-12-08T01:12:30.000Z",
        agent: "explore",
        model: "openai/gpt-5.2",
        output: "Found 3 call sites",
      }),
      task("st_2", "running", {
        label: "Build the subagent boxes",
        startedAt: "2026-12-08T01:40:17.000Z",
        category: "visual-engineering",
        model: "anthropic/claude-opus-4-5",
        output: "Rendering the boxes",
        turns: 12,
        toolCalls: 31,
        costUsd: 0.5,
      }),
      task("st_3", "error", { startedAt: "2026-12-08T01:50:00.000Z", completedAt: "2026-12-08T01:51:05.000Z", error: "Lint failed" }),
      task("st_4", "pending", { label: "Write the docs", createdAt: "2026-12-08T01:56:55.000Z" }),
    ];

    /** The names the boxes of `tasks` say, oldest first. */
    const names = ["Survey the code", "Build the subagent boxes", "st_3", "Write the docs"];

    /** What the screen reader's list of the lane's subagents says of each. */
    const subagents = () =>
      within(screen.getByRole("list", { name: "Subagents of this lane" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent);

    it("draws each subagent, oldest first, in a box as a step's with a tag: its name, state, time, progress, runner, and output", () => {
      render(<LaneDag dag={{ at: now, runs: [], tasks }} />);
      const build = box("Build the subagent boxes")!;

      expect(build).toHaveAttribute("data-state", "running");
      expect(build).toHaveTextContent("Running · 19m 43s");
      expect(within(build).getByText("12 turns · 31 tools · $0.50")).toBeInTheDocument();
      expect(within(build).getByText("visual-engineering")).toBeInTheDocument();
      expect(within(build).getByText("anthropic/claude-opus-4-5")).toBeInTheDocument();
      expect(build).not.toHaveTextContent("category:");
      expect(within(build).getByText("Rendering the boxes")).toBeInTheDocument();
      expect(box("Survey the code")).toHaveTextContent("Completed · 12m 30s");
      expect(box("st_3")).toHaveAttribute("title", "st_3\nFailed · 1m 5s\nLint failed");
      // Each box has the tag that tells it from a step's, ahead of its name in the box's text.
      for (const name of names) expect(within(box(name)!).getByText("Subagent")).toBeInTheDocument();
      expect(box("Write the docs")).toHaveTextContent(/^SubagentWrite the docsPending · waiting 3m 5s$/);
      expect(Array.from(document.querySelectorAll("[data-state]"), (element) => element.getAttribute("data-state"))).toEqual([
        "completed",
        "running",
        "error",
        "pending",
      ]);
      expect(subagents()).toEqual([
        "Survey the code: Completed · 12m 30s, explore · openai/gpt-5.2, Found 3 call sites",
        "Build the subagent boxes: Running · 19m 43s, category:visual-engineering · anthropic/claude-opus-4-5, 12 turns · 31 tools · $0.50, Rendering the boxes",
        "st_3: Failed · 1m 5s, Lint failed",
        "Write the docs: Pending · waiting 3m 5s",
      ]);
    });

    it("cuts a subagent's output to two lines, and keeps all of it in its title and the screen reader's list", () => {
      const output = "Rendering the subagent boxes with their runner and the latest line of output cut short ".repeat(3).trim();
      render(<LaneDag dag={{ at: now, runs: [], tasks: [task("st_12", "running", { label: "Wordy", output })] }} />);

      const span = within(box("Wordy")!).getByText(output);
      expect(span.style.display).toBe("-webkit-box");
      expect(span.style.webkitLineClamp).toBe("2");
      expect(box("Wordy")).toHaveAttribute("title", expect.stringContaining(output));
      expect(subagents()[0]).toContain(output);
    });

    it("says the state omo names a subagent in, draws one it does not name as unknown, and says why a lost one failed", () => {
      const settled = [
        task("st_5", "paused", { startedAt: "2026-12-08T01:59:00.000Z" }),
        task("st_6", "cancelled"),
        task("st_7", "interrupted", { error: "Interrupted by the lead" }),
        task("st_8", "lost", { error: "Session not found" }),
        task("st_9", "mystery"),
      ];
      render(<LaneDag dag={{ at: now, runs: [], tasks: settled }} />);

      expect(box("st_5")).toHaveTextContent(/^Subagentst_5Paused · 1m 0s$/);
      expect(box("st_6")).toHaveTextContent(/^Subagentst_6Cancelled$/);
      expect(box("st_7")).toHaveAttribute("title", "st_7\nInterrupted");
      expect(box("st_8")).toHaveAttribute("title", "st_8\nLost\nSession not found");
      expect(box("st_9")).toHaveTextContent(/^Subagentst_9mystery$/);
    });

    it("counts a settled subagent's time from its start, or from its creation when the bridge never saw it start", () => {
      const settled = [
        task("st_10", "completed", {
          label: "Seen running",
          createdAt: "2026-12-08T01:50:00.000Z",
          startedAt: "2026-12-08T01:55:00.000Z",
          completedAt: "2026-12-08T01:56:00.000Z",
        }),
        task("st_11", "completed", { label: "Settled unseen", createdAt: "2026-12-08T01:58:00.000Z", completedAt: "2026-12-08T01:58:45.000Z" }),
      ];
      render(<LaneDag dag={{ at: now, runs: [], tasks: settled }} />);

      expect(box("Seen running")).toHaveTextContent(/^SubagentSeen runningCompleted · 1m 0s$/);
      expect(box("Settled unseen")).toHaveTextContent(/^SubagentSettled unseenCompleted · 45s$/);
    });

    it("heads a lane with no runs with its subagents and how many run, as their box's label says", () => {
      render(<LaneDag dag={{ at: now, runs: [], tasks }} />);

      expect(screen.queryByRole("button", { name: "Subagents" })).not.toBeInTheDocument();
      expect(
        within(screen.getByRole("heading", { name: "Subagents" }).parentElement!).getByText("1 running · 4 total"),
      ).toBeInTheDocument();
      expect(document.querySelector("[data-subagents]")).toHaveTextContent("Subagents 1 running · 4 total");
      expect(screen.queryByRole("button", { name: "Workflow" })).not.toBeInTheDocument();
    });

    it("says how long ago the lane reported its subagents in their heading, and in the workflow's once it has runs", () => {
      const { rerender } = render(<LaneDag dag={{ at: now - 12_000, runs: [], tasks }} />);

      expect(screen.getByText("Reported 12 s ago")).toBeInTheDocument();

      rerender(<LaneDag dag={{ at: now - 12_000, runs: [probe], tasks }} />);

      expect(screen.getByRole("heading", { name: "Workflow" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Subagents" })).not.toBeInTheDocument();
      expect(screen.getByText("Reported 12 s ago")).toBeInTheDocument();
    });

    it("draws the subagents in the runs' graph, in a box below the runs' boxes, with no section of their own", () => {
      // A panel that reads two boxes side by side.
      panelWidth(560);
      const widened = { ...shipping, nodes: [...shipping.nodes, step("docs", "pending", ["plan"])], waves: [["plan"], ["build", "lint", "docs"]] };
      render(<LaneDag dag={{ at: now, runs: [probe, widened], tasks }} />);
      const graph = box("plan")!.closest(".react-flow");

      expect(graph).not.toBeNull();
      for (const name of names) expect(box(name)!.closest(".react-flow")).toBe(graph);
      expect(screen.getByRole("heading", { name: "Workflow" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Subagents" })).not.toBeInTheDocument();
      expect(within(box("plan")!).queryByText("Subagent")).not.toBeInTheDocument();
      expect(document.querySelector("[data-subagents]")).toHaveTextContent("Subagents 1 running · 4 total");
      // The subagents' box is as wide as a run's, in line with it, and as far below the last run's box as the runs'
      // boxes are apart.
      const [probeBox, shippingBox] = [runBox(0), runBox(1)];
      const subagentsBox = placed(document.querySelector("[data-subagents]")!);
      expect(subagentsBox).toMatchObject({ x: shippingBox.x, width: shippingBox.width });
      expect(subagentsBox.y - (shippingBox.y + shippingBox.height)).toBe(shippingBox.y - (probeBox.y + probeBox.height));
      // Their boxes, as tall as the steps' and in line with their columns, fill rows of two, oldest first and left to
      // right, as far apart as the boxes of a wave's grid.
      const [first, second, third, fourth] = names.map((name) => placed(box(name)!));
      const gap = second.x - (first.x + first.width);
      expect(first).toMatchObject({ x: placed(box("plan")!).x, height: placed(box("plan")!).height });
      expect(first.y).toBeGreaterThan(subagentsBox.y);
      const [build, lint] = ["Build the view", "lint"].map((name) => placed(box(name)!));
      expect(gap).toBe(lint.x - (build.x + build.width));
      expect(second.y).toBe(first.y);
      expect(third).toMatchObject({ x: first.x, y: first.y + first.height + gap });
      expect(fourth).toMatchObject({ x: second.x, y: third.y });
      expect(stepsOf("Ship the view")).toHaveLength(4);
      expect(subagents()).toHaveLength(4);
    });

    it("lays the subagents out in rows as many boxes wide as the panel reads, up to four", () => {
      const many = Array.from({ length: 12 }, (_, index) => task(`st_${index + 1}`, "completed"));
      /** How many columns and rows the subagents' boxes fill, and whether their box is wider than tall. */
      const grid = () => {
        const boxes = Array.from(document.querySelectorAll(".react-flow__node-subagent"), placed);
        const group = placed(document.querySelector("[data-subagents]")!);
        return {
          columns: new Set(boxes.map(({ x }) => x)).size,
          rows: new Set(boxes.map(({ y }) => y)).size,
          wide: group.width > group.height,
        };
      };
      const first = render(<LaneDag dag={{ at: now, runs: [], tasks: many.slice(0, 3) }} />);

      // Before the panel's width is known a row holds one box.
      expect(grid()).toEqual({ columns: 1, rows: 3, wide: false });
      first.unmount();

      panelWidth(560);
      const second = render(<LaneDag dag={{ at: now, runs: [], tasks: many.slice(0, 4) }} />);

      expect(grid()).toEqual({ columns: 2, rows: 2, wide: true });
      // Oldest first, left to right and then the next row.
      const [one, two, three] = ["st_1", "st_2", "st_3"].map((name) => placed(box(name)!));
      expect([two.y === one.y, two.x > one.x, three.x === one.x, three.y > one.y]).toEqual([true, true, true, true]);
      second.unmount();

      panelWidth(2000);
      render(<LaneDag dag={{ at: now, runs: [], tasks: many }} />);

      expect(grid()).toEqual({ columns: 4, rows: 3, wide: true });
    });

    it("fits the graph again when a subagent comes or goes", () => {
      const { rerender } = render(<LaneDag dag={{ at: now, runs: [shipping] }} />);
      const fitted = fits.later.length;

      // A subagent with little to say makes no box taller: its box below the runs, and the layout's key, say it came.
      rerender(<LaneDag dag={{ at: now, runs: [shipping], tasks: [task("st_1", "running")] }} />);

      expect(fits.later.length).toBeGreaterThan(fitted);
      const refitted = fits.later.length;

      rerender(<LaneDag dag={{ at: now, runs: [shipping], tasks: [] }} />);

      expect(fits.later.length).toBeGreaterThan(refitted);
    });
  });
});
