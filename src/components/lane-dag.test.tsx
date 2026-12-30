import { act, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import type { FitViewOptions } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LaneDag } from "@/components/lane-dag";
import { barStyles } from "@/lib/status-styles";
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

/** The classes of the tint a completed step's box is drawn in, which a dimmed step's box drops for the card's. */
const doneTint = barStyles.done.split(" ");

/** Where React Flow places the node `element` is drawn in, and the node's size, in pixels at zoom 1. */
function placed(element: Element) {
  const node = element.closest<HTMLElement>(".react-flow__node")!;
  const [, x, y] = /translate\((-?[\d.]+)px, ?(-?[\d.]+)px\)/.exec(node.style.transform)!;
  return { x: Number(x), y: Number(y), width: Number.parseFloat(node.style.width), height: Number.parseFloat(node.style.height) };
}

/** The visible path of the dependency from `source` to `target` in the first run. */
function dependencyPath(source: string, target: string) {
  const path = document.querySelector(`.react-flow__edge[data-id="0:${source}->${target}"] .react-flow__edge-path`);
  expect(path).toBeInTheDocument();
  return path!.getAttribute("d")!;
}

/** The endpoints and curve control points in a routed path, in drawing order. */
const pathPoints = (path: string) => Array.from(path.matchAll(/(-?[\d.]+),(-?[\d.]+)/g), ([, x, y]) => ({
  x: Number(x), y: Number(y),
}));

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

/** A fit as the graph asks for it: to `nodes`, or the whole graph, with a margin, within a zoom of 0.75 to 1. */
const fitTo = (nodes?: { id: string }[]) => ({ padding: 0.1, nodes, minZoom: 0.75, maxZoom: 1 });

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

  it("wraps each run's label in its box and starts every run's waves below the label with the most lines", () => {
    const named = (runId: string, name: string): SupervisorDagRun => ({ ...fanOut(1), runId, name });
    const long = "Keep a closed lane's last workflow graph";
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [named("dag_a", "Probe")] }} />);

    // A label of one line keeps its row 20 pixels tall, the wave's label 8 pixels below it.
    expect(screen.getByText("Wave 1 · 0/1")).toHaveStyle({ top: "36px" });

    rerender(<LaneDag dag={{ at: Date.now(), runs: [named("dag_a", "Probe"), named("dag_b", long)] }} />);

    expect(within(document.querySelector<HTMLElement>('[data-run="1"]')!).getByText(long)).not.toHaveClass("truncate");
    // The long name wraps its label to two lines in a box a column wide, by the estimate jsdom falls back to: both
    // runs' waves start a line lower.
    for (const label of screen.getAllByText("Wave 1 · 0/1")) expect(label).toHaveStyle({ top: "52px" });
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
    expect(box("scan")).toHaveAttribute("data-dimmed", "true");
    expect(box("scan")?.firstElementChild).toHaveClass("border-border", "bg-card");
    expect(screen.getByText("Wave 2 · 1/2")).not.toHaveAttribute("data-done");
    expect(box("g")).not.toHaveAttribute("data-dimmed");
    expect(box("g")?.firstElementChild).toHaveClass(...doneTint);
  });

  it("draws a dimmed step on its opaque card in the card's border and fill, not its tint, and fades none of it", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [overlapping] }} />);

    const card = box("scan")!;
    expect(card).toHaveAttribute("data-dimmed", "true");
    expect(card).toHaveClass("bg-card");
    expect(Array.from(card.classList).some((name) => name.includes("opacity-"))).toBe(false);
    const dimmed = card.firstElementChild!;
    expect(dimmed).toHaveClass("border-border", "bg-card");
    expect(doneTint.filter((name) => dimmed.classList.contains(name))).toEqual([]);
    for (const element of [dimmed, ...Array.from(dimmed.querySelectorAll("*"))]) {
      expect(Array.from(element.classList).filter((name) => name.includes("opacity-"))).toEqual([]);
    }
  });

  it("sets apart no wave of a run that has ended, nor dims its steps", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [probe] }} />);

    expect(screen.queryByText(/^Waves? [\d, ]+ of \d+$/)).not.toBeInTheDocument();
    expect(document.querySelector("[data-current]")).toBeNull();
    expect(screen.getByText("Wave 2 · 1/1")).toHaveAttribute("data-wave", "1");
    expect(box("b")).not.toHaveAttribute("data-dimmed");
    expect(box("b")?.firstElementChild).toHaveClass(...doneTint);
  });

  it("starts every column's steps at its top, right below the waves' labels, however many steps it has", () => {
    const tidying = { ...releasing, nodes: [...releasing.nodes, step("tidy", "pending")] };
    render(<LaneDag dag={{ at: Date.now(), runs: [tidying, fanOut(5)] }} />);

    // The runs' labels take a row of 28 pixels and the waves' labels 28 more. Columns of one step, of two, of the steps
    // no wave names, and of five, which takes five rows, all start there; a column's second step stands a box and a
    // row's gap of 12 pixels below its first.
    expect(["scan", "build-a", "build-b", "ship", "tidy", "check-1"].map((name) => placed(box(name)!).y)).toEqual([
      56, 56, 56 + 76 + 12, 56, 56, 56,
    ]);
  });

  it("stacks a wave's steps one above another in a single column one box wide, however many steps it has", () => {
    const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
    const fanned: SupervisorDagRun = {
      ...releasing,
      nodes: [step("scan", "completed"), ...[...ids("f", 5), ...ids("e", 11)].map((id) => step(id, "pending", ["scan"]))],
      waves: [["scan"], ids("f", 5), ids("e", 11)],
    };
    render(<LaneDag dag={{ at: Date.now(), runs: [fanned] }} />);
    /** Where the steps named `names` sit in their wave's column: each one's box column and height below the first. */
    const cells = (names: string[]) => {
      const boxes = names.map((name) => placed(box(name)!));
      return boxes.map(({ x, y }) => [(x - boxes[0].x) / (256 + 12), y - boxes[0].y]);
    };
    // A row is a box of 76 pixels and a gap of 12 below it, and 12 more for each edge from `scan` into the first five
    // steps of wave 3 that crosses wave 2 there: three below its first row, and one below each of the next two.
    const rowTops = [0, 76 + 48, 2 * 76 + 72, 3 * 76 + 96, 4 * 76 + 108];
    const rowTop = (row: number) => rowTops[row] ?? rowTops[4] + (row - 4) * (76 + 12);

    // Five steps take five rows of one column in the wave's order, and eleven take eleven, the rows of every column
    // lined up.
    expect(cells(ids("f", 5))).toEqual(ids("f", 5).map((_, row) => [0, rowTop(row)]));
    expect(cells(ids("e", 11))).toEqual(ids("e", 11).map((_, row) => [0, rowTop(row)]));
    // Each wave's frame is one box wide and the room around it, however many steps it has, and each wave starts 96
    // pixels after the one before it ends, room for the edges between them.
    expect(["Wave 1 · 1/1", "Wave 2 · 0/5", "Wave 3 · 0/11"].map((label) => placed(screen.getByText(label)).width)).toEqual([
      256 + 2 * 8,
      256 + 2 * 8,
      256 + 2 * 8,
    ]);
    const [scan, f1, e1] = ["scan", "f1", "e1"].map((name) => placed(box(name)!));
    expect([f1.x - (scan.x + 256), e1.x - (f1.x + 256)]).toEqual([96, 96]);
    // The run's box holds the three columns and the gaps between them, and the tallest column's eleven rows.
    const run = placed(document.querySelector('[data-run="0"]')!);
    expect(run.width).toBe(2 * (8 + 8) + 3 * 256 + 2 * 96);
    expect(run.height).toBe(placed(box("e11")!).y + 76 + 8 + 8);
  });

  it("keeps a gray, thinner dashed edge out of a pending step apart from one out of a running step with reduced motion", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const run: SupervisorDagRun = {
      ...releasing,
      nodes: [step("wait", "pending"), step("go", "running"), step("after-wait", "pending", ["wait"]), step("after-go", "pending", ["go"])],
      waves: [["wait", "go"], ["after-wait", "after-go"]],
    };
    render(<LaneDag dag={{ at: Date.now(), runs: [run] }} />);

    const edge = (id: string) => document.querySelector<SVGGElement>(`.react-flow__edge[data-id="0:${id}"]`)!;
    const pending = edge("wait->after-wait");
    expect(pending.classList.contains("animated")).toBe(false);
    expect(pending.querySelector("path")).toHaveStyle({ strokeWidth: "1.5", strokeDasharray: "5" });
    expect(pending.querySelector("path")).not.toHaveStyle({ stroke: "var(--foreground)" });
    const running = edge("go->after-go");
    expect(running.classList.contains("animated")).toBe(false);
    expect(running.querySelector("path")).toHaveStyle({ stroke: "var(--foreground)", strokeWidth: "2.5", strokeDasharray: "5" });
  });

  it("draws a still dashed edge out of a step that has yet to run, and a plain one out of a step that did not complete", () => {
    const waiting = ["pending", "blocked", "scheduled"];
    const ended = ["failed", "cancelled", "skipped"];
    const states = [...waiting, ...ended];
    const run: SupervisorDagRun = {
      ...releasing,
      nodes: [...states.map((state) => step(state, state)), step("join", "pending", states)],
      waves: [states, ["join"]],
    };
    render(<LaneDag dag={{ at: Date.now(), runs: [run] }} />);

    const looks = states.map((state) => {
      const edge = document.querySelector<SVGGElement>(`.react-flow__edge[data-id="0:${state}->join"]`)!;
      return [state, edge.classList.contains("animated"), edge.querySelector("path")!.style.strokeDasharray];
    });
    expect(looks).toEqual([
      ...waiting.map((state) => [state, false, "5"]),
      ...ended.map((state) => [state, false, ""]),
    ]);
  });

  it("joins dependent steps with edges that have no arrowheads or arrows between waves", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [probe, releasing] }} />);

    // An edge leads into each step from each step it depends on, across waves, within its run alone; the edges out of a
    // running step move.
    const edges = Array.from(document.querySelectorAll<SVGGElement>(".react-flow__edge"));
    for (const path of document.querySelectorAll(".react-flow__edge path")) {
      expect(path).not.toHaveAttribute("marker-end");
    }
    expect(document.querySelectorAll("marker")).toHaveLength(0);
    expect(edges.map((edge) => [edge.dataset.id, edge.classList.contains("animated")])).toEqual([
      ["0:a->b", false],
      ["1:scan->build-a", false],
      ["1:scan->build-b", false],
      ["1:build-a->ship", true],
      ["1:build-b->ship", true],
    ]);
    // An edge out of a completed step is solid and stands out; one out of a running step is dashed, and moves.
    for (const edge of [edges[0], edges[1], edges[2]]) {
      expect(edge.querySelector("path")).toHaveStyle({ stroke: "var(--foreground)", strokeWidth: "2" });
      expect(edge.querySelector("path")?.style.strokeDasharray).toBe("");
    }
    for (const edge of [edges[3], edges[4]]) {
      expect(edge.querySelector("path")).toHaveStyle({ stroke: "var(--foreground)", strokeWidth: "2.5", strokeDasharray: "5" });
    }
    expect(dependencyPath("a", "b")).toMatch(/^M [\d.,]+ C [\d.,]+ [\d.,]+ [\d.,]+$/);
    // No arrow stands between the waves' labels; the labels themselves still render.
    expect(document.querySelector("[data-wave-order]")).toBeNull();
    expect(screen.getByText("Wave 2 · 0/2")).toBeInTheDocument();
    expect(screen.getByText("Wave 3 · 0/1")).toBeInTheDocument();
  });

  it("spreads three incoming edges down the target's left face in source row order", () => {
    const sources = ["upper", "middle", "lower"];
    const run = {
      ...releasing,
      nodes: [...sources.map((id) => step(id, "completed")), step("join", "pending", [...sources].reverse())],
      waves: [sources, ["join"]],
    };
    render(<LaneDag dag={{ at: Date.now(), runs: [run] }} />);

    const { x, y, height } = placed(box("join")!);
    expect(sources.map((source) => pathPoints(dependencyPath(source, "join")).at(-1))).toEqual([
      { x, y: y + height / 4 },
      { x, y: y + height / 2 },
      { x, y: y + 3 * height / 4 },
    ]);
  });

  it("routes a curved edge that skips a wave through a row gap without entering either intermediate card", () => {
    const run = {
      ...releasing,
      nodes: [...releasing.nodes.filter(({ id }) => id !== "ship"),
        step("lower", "completed"), step("skip", "pending", ["lower"])],
      waves: [["scan", "lower"], ["build-a", "build-b"], ["skip"]],
    };
    render(<LaneDag dag={{ at: Date.now(), runs: [run] }} />);

    const path = dependencyPath("lower", "skip");
    expect(path).toContain(" C ");
    const points = pathPoints(path);
    const upper = placed(box("build-a")!);
    const lower = placed(box("build-b")!);
    const segments = points.slice(1).map((end, i) => ({ start: points[i], end }));
    // The straight line across the intermediate column runs from face to face, where the curves beside it end.
    const crossing = segments.find(({ start, end }) => start.x <= upper.x && end.x >= upper.x + upper.width);
    expect(crossing).toBeDefined();
    expect(crossing?.start.y).toBe(crossing?.end.y);
    // The gap it crosses in widens to hold it a row's gap from either card, rather than squeeze it between them.
    expect(crossing!.start.y - (upper.y + upper.height)).toBeGreaterThanOrEqual(12);
    expect(lower.y - crossing!.start.y).toBeGreaterThanOrEqual(12);
    for (const { start, end } of segments) {
      for (const card of [upper, lower]) {
        const overlaps = Math.min(start.x, end.x) < card.x + card.width && Math.max(start.x, end.x) > card.x
          && Math.min(start.y, end.y) < card.y + card.height && Math.max(start.y, end.y) > card.y;
        expect(overlaps).toBe(false);
      }
    }
  });

  it("draws every dependency path without a Q, H, or V command", () => {
    const skipping = {
      ...releasing,
      nodes: [...releasing.nodes, step("lower", "completed"), step("skip", "pending", ["lower"])],
      waves: [["scan", "lower"], ["build-a", "build-b"], ["ship", "skip"]],
    };
    // Listed out of wave order, the dependency leads back from the later column to the earlier one.
    const reversed = { ...probe, runId: "dag_9", name: "Reversed", waves: [["b"], ["a"]] };
    render(<LaneDag dag={{ at: Date.now(), runs: [probe, skipping, reversed] }} />);

    const paths = Array.from(document.querySelectorAll(".react-flow__edge-path"), (path) => path.getAttribute("d"));
    expect(paths).toHaveLength(7);
    for (const path of paths) expect(path).not.toMatch(/[QHV]/i);
  });

  it("orders a later column by mean predecessor row, keeping ties and steps without predecessors stable", () => {
    const sources = ["top", "next", "third", "bottom"];
    const later = [
      step("independent-b", "pending"),
      step("mean-two", "pending", ["top", "next", "bottom", "third"]),
      step("second-row", "pending", ["next"]),
      step("first-row", "pending", ["top"]),
      step("same-mean", "pending", ["bottom", "top"]),
      step("independent-a", "pending", ["not-in-run"]),
    ];
    const run = {
      ...releasing,
      nodes: [...sources.map((id) => step(id, "completed")), ...later],
      waves: [sources, later.map(({ id }) => id)],
    };
    render(<LaneDag dag={{ at: Date.now(), runs: [run] }} />);

    const ids = ["first-row", "second-row", "mean-two", "same-mean", "independent-b", "independent-a"];
    const cards = ids.map((id) => placed(box(id)!));
    const { y, height } = placed(box("top")!);
    expect(cards.map((card) => card.y)).toEqual(ids.map((_, i) => y + i * (height + 12)));
  });

  it("sizes the graph's panel to the graph: a taller wave gets a taller panel, up to 480 pixels", () => {
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [shipping] }} />);
    const twoWaves = panelHeight();

    rerender(<LaneDag dag={{ at: Date.now(), runs: [shipping, fanOut(6)] }} />);
    const sixSteps = panelHeight();

    // A wave's steps stand in one column: forty steps take forty rows, more than the panel's most height holds.
    rerender(<LaneDag dag={{ at: Date.now(), runs: [shipping, fanOut(6), fanOut(40)] }} />);

    expect(sixSteps).toBeGreaterThan(twoWaves);
    expect(panelHeight()).toBe(480);
  });

  it("leaves the scrolling to the graph's panel, which takes all the room a filling window has and no more", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [shipping] }} fill />);
    const body = screen.getByRole("heading", { name: "Workflow" }).parentElement!.parentElement!.nextElementSibling!;
    const panel = body.firstElementChild as HTMLElement;

    // The window's body passes its room on rather than scroll, and no height or least height keeps the panel taller.
    expect(body.className).not.toMatch(/overflow-(?:y-)?(?:auto|scroll)/);
    expect([panel.style.height, panel.style.minHeight]).toEqual(["", ""]);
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

  it("scrolls as far as the zoomed graph reaches past the panel's view, and pans the view as it scrolls", () => {
    // jsdom lays nothing out: give the panel's view, and the box React Flow measures itself by, the same size.
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(600);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
    // React Flow fits the view on the frame after it is asked to, and with less motion asked for, at once.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    render(<LaneDag dag={{ at: Date.now(), runs: [chain(2, 1)] }} />);
    fireEvent.click(screen.getByRole("button", { name: "Fit to view" }));
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    // The scroller holds the spacer, which holds React Flow in the view's corner.
    const spacer = document.querySelector(".react-flow")!.parentElement!.parentElement!;
    const scroller = spacer.parentElement!;
    /** Where React Flow draws the graph's origin in the view, in pixels. */
    const pan = () => {
      const viewport = document.querySelector<HTMLElement>(".react-flow__viewport")!;
      const [, x, y] = /translate\((-?[\d.]+)px, ?(-?[\d.]+)px\)/.exec(viewport.style.transform)!;
      return { x: Number(x), y: Number(y) };
    };

    // Fitted, the graph keeps to the view with its margin: the spacer reaches no further, and starts where it does.
    expect(Number.parseFloat(spacer.style.width)).toBeLessThanOrEqual(600);
    expect(Number.parseFloat(spacer.style.height)).toBeLessThanOrEqual(300);
    expect([spacer.style.minWidth, spacer.style.minHeight]).toEqual(["calc(100% + 0px)", "calc(100% + 0px)"]);

    fireEvent.wheel(document.querySelector(".react-flow__pane")!, { ctrlKey: true, deltaY: -500 });

    // Zoomed in, the graph reaches past the view's right and bottom ends.
    expect(Number.parseFloat(spacer.style.width)).toBeGreaterThan(600);
    expect(Number.parseFloat(spacer.style.height)).toBeGreaterThan(300);

    const before = pan();
    scroller.scrollLeft += 40;
    scroller.scrollTop += 30;
    fireEvent.scroll(scroller);

    expect(pan().x).toBeCloseTo(before.x - 40);
    expect(pan().y).toBeCloseTo(before.y - 30);
  });

  it("leaves nothing to scroll along an axis where the whole graph keeps to the view, closer to its edge than a fit's margin", () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(600);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    render(<LaneDag dag={{ at: Date.now(), runs: [chain(2, 1)] }} />);
    fireEvent.click(screen.getByRole("button", { name: "Fit to view" }));
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    const spacer = document.querySelector(".react-flow")!.parentElement!.parentElement!;
    const viewport = document.querySelector<HTMLElement>(".react-flow__viewport")!;
    const left = () => Number(/translate\((-?[\d.]+)px/.exec(viewport.style.transform)![1]);

    // Pan the graph to 10 pixels from the view's left edge, short of the 25 pixel margin a fit leaves.
    const fitted = left();
    expect(fitted).toBeGreaterThan(10);
    drag(document.querySelector(".react-flow__pane")!, 10 - fitted);

    expect(left()).toBeCloseTo(10);
    expect([spacer.style.width, spacer.style.minWidth]).toEqual(["0px", "calc(100% + 0px)"]);
  });

  describe("in a 375 pixel panel", () => {
    // jsdom lays nothing out: give the panel the width of a phone.
    const narrow = () => vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(375);

    it("opens centered on the active wave without panning when Strict Mode replays the mount", () => {
      narrow();
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(300);
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(375);
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
      render(<LaneDag dag={{ at: Date.now(), runs: [chain(8, 5)] }} />, { reactStrictMode: true });

      const wave = placed(screen.getByText(/^Wave 6 ·/));
      const viewport = document.querySelector<HTMLElement>(".react-flow__viewport");
      const left = Number(/translate\((-?[\d.]+)px/.exec(viewport?.style.transform ?? "")?.[1]);
      expect(zoomOf()).toBe(1);
      expect(left + wave.x + wave.width / 2).toBeCloseTo(375 / 2);
      expect(fits.later).toHaveLength(0);
    });

    it("fits the wave the run is at when the graph is wider than the panel, and follows the run to its next wave", () => {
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

    it("fits the wave the run is at in a graph of two waves, wider than the panel at the least zoom", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [chain(2, 1)] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo([{ id: "wave:0:1" }]));
    });

    it("fits the whole graph when it fits the panel, as a graph of one wave does at the least zoom", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [chain(1, 0)] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo());
    });

    it("fits the newest run's box when no run is running or paused and the graph is wider than the panel", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [probe, { ...probe, runId: "dag_6" }] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo([{ id: "run:1" }]));
    });

    it("keeps the wave the run is at in focus beside the lane's subagents", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [chain(8, 5)], tasks: [{ id: "st_1", state: "running" }] }} />);

      expect(fits.first.at(-1)).toEqual(fitTo([{ id: "wave:0:5" }]));
    });

    it("fits the subagents' box when the lane has no runs and the graph is wider than the panel", () => {
      narrow();
      const tasks = Array.from({ length: 9 }, (_, index) => ({ id: `st_${index + 1}`, state: "running" }));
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
        expect(within(build).getByText(text).parentElement).toBe(build.firstElementChild);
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

    it("draws the subagents in the runs' graph, in a box after the runs' boxes, with no section of their own", () => {
      // A second wave of three steps takes three rows of its column.
      const widened = { ...shipping, nodes: [...shipping.nodes, step("docs", "pending", ["plan"])], waves: [["plan"], ["build", "lint", "docs"]] };
      render(<LaneDag dag={{ at: now, runs: [probe, widened], tasks }} />);
      const graph = box("plan")!.closest(".react-flow");

      expect(graph).not.toBeNull();
      for (const name of names) expect(box(name)!.closest(".react-flow")).toBe(graph);
      expect(screen.getByRole("heading", { name: "Workflow" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Subagents" })).not.toBeInTheDocument();
      expect(within(box("plan")!).queryByText("Subagent")).not.toBeInTheDocument();
      expect(document.querySelector("[data-subagents]")).toHaveTextContent("Subagents 1 running · 4 total");
      // The subagents' box is as tall as a run's, and as far after the last run's box as the runs' boxes are apart.
      const [probeBox, shippingBox] = [0, 1].map((run) => placed(document.querySelector(`[data-run="${run}"]`)!));
      const subagentsBox = placed(document.querySelector("[data-subagents]")!);
      expect(subagentsBox.height).toBe(shippingBox.height);
      expect(subagentsBox.x - (shippingBox.x + shippingBox.width)).toBe(shippingBox.x - (probeBox.x + probeBox.width));
      // Their boxes, as tall as the steps' and in line with their rows, fill columns of three, the rows of the run's
      // column with the most steps, oldest first and from the top down, the columns as far apart as the boxes of a
      // column.
      const [first, second, third, fourth] = names.map((name) => placed(box(name)!));
      const gap = second.y - (first.y + first.height);
      expect(first).toMatchObject({ y: placed(box("Build the view")!).y, height: placed(box("plan")!).height });
      expect(gap).toBeGreaterThan(0);
      expect(second.x).toBe(first.x);
      expect(third).toMatchObject({ x: first.x, y: second.y + second.height + gap });
      expect(fourth).toMatchObject({ x: first.x + first.width + gap, y: first.y });
      expect(stepsOf("Ship the view")).toHaveLength(4);
      expect(subagents()).toHaveLength(4);
    });

    it("lays the subagents of a lane with no runs out in a row for each three, up to three rows, wider than tall", () => {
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
      const { rerender } = render(<LaneDag dag={{ at: now, runs: [], tasks: many.slice(0, 3) }} />);

      expect(grid()).toEqual({ columns: 3, rows: 1, wide: true });

      rerender(<LaneDag dag={{ at: now, runs: [], tasks: many.slice(0, 4) }} />);

      expect(grid()).toEqual({ columns: 2, rows: 2, wide: true });

      rerender(<LaneDag dag={{ at: now, runs: [], tasks: many }} />);

      expect(grid()).toEqual({ columns: 4, rows: 3, wide: true });
    });

    it("fits the graph again when a subagent comes or goes", () => {
      const { rerender } = render(<LaneDag dag={{ at: now, runs: [shipping] }} />);
      const fitted = fits.later.length;

      // A subagent with little to say makes no box taller and the graph no taller: only the layout's key says it came.
      rerender(<LaneDag dag={{ at: now, runs: [shipping], tasks: [task("st_1", "running")] }} />);

      expect(fits.later.length).toBeGreaterThan(fitted);
      const refitted = fits.later.length;

      rerender(<LaneDag dag={{ at: now, runs: [shipping], tasks: [] }} />);

      expect(fits.later.length).toBeGreaterThan(refitted);
    });
  });
});
