import { fireEvent, render, screen, within } from "@testing-library/react";
import type { FitViewOptions } from "@xyflow/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LaneDag } from "@/components/lane-dag";
import type { SupervisorDagNode, SupervisorDagRun } from "@/lib/supervisor-status";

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
const box = (name: string) => screen.getByText(name).closest("[data-state]");

/** What the screen reader's list of the run named `run` says of each of its steps. */
const stepsOf = (run: string) =>
  within(screen.getByRole("list", { name: `Steps of ${run}` }))
    .getAllByRole("listitem")
    .map((item) => item.textContent);

/** The height, in pixels, of the panel the graph is drawn in: the one the Workflow heading folds. */
function panelHeight(): number {
  const heading = screen.getByRole("button", { name: "Workflow" });
  return Number.parseFloat(document.getElementById(heading.getAttribute("aria-controls")!)!.style.height);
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
    expect(box("lint")).toHaveAttribute("title", "lint\n2 lint errors");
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

  it("labels each wave's column and sets apart the wave a running run is at", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [releasing] }} />);

    expect(screen.getByText("Wave 2 of 3")).toBeInTheDocument();
    const current = document.querySelectorAll('[data-current="true"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("data-wave", "1");
    expect(screen.getByText("Wave 1")).toHaveAttribute("data-wave", "0");
    expect(screen.getByText("Wave 2 · Now")).toHaveAttribute("data-wave", "1");
    expect(screen.getByText("Wave 3")).toHaveAttribute("data-wave", "2");
  });

  it("sets apart no wave of a run that has ended", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [probe] }} />);

    expect(screen.queryByText(/^Wave \d+ of \d+$/)).not.toBeInTheDocument();
    expect(document.querySelector("[data-current]")).toBeNull();
    expect(screen.getByText("Wave 2")).toHaveAttribute("data-wave", "1");
  });

  it("folds the graph away under its heading, keeping the run's line", () => {
    render(<LaneDag dag={{ at: Date.now(), runs: [shipping] }} />);
    const heading = screen.getByRole("button", { name: "Workflow" });

    fireEvent.click(heading);

    expect(heading).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "Steps of Ship the view" })).not.toBeInTheDocument();
    expect(screen.queryByText("Build the view")).not.toBeInTheDocument();
    expect(screen.getByText("Ship the view")).toBeInTheDocument();
    expect(screen.getByText("1/3 done")).toBeInTheDocument();
  });

  it("sizes the graph's panel to the graph: a taller wave gets a taller panel, up to 480 pixels", () => {
    const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [shipping] }} />);
    const twoWaves = panelHeight();

    rerender(<LaneDag dag={{ at: Date.now(), runs: [shipping, fanOut(6)] }} />);
    const sixSteps = panelHeight();

    rerender(<LaneDag dag={{ at: Date.now(), runs: [shipping, fanOut(6), fanOut(20)] }} />);

    expect(sixSteps).toBeGreaterThan(twoWaves);
    expect(panelHeight()).toBe(480);
  });

  describe("in a 375 pixel panel", () => {
    // jsdom lays nothing out: give the panel the width of a phone.
    const narrow = () => vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(375);

    it("fits the wave the run is at when the graph is wider than the panel, and follows the run to its next wave", () => {
      narrow();
      const { rerender } = render(<LaneDag dag={{ at: Date.now(), runs: [chain(8, 5)] }} />);

      expect(fits.first.at(-1)).toEqual({ padding: 0.1, nodes: [{ id: "wave:0:5" }] });

      rerender(<LaneDag dag={{ at: Date.now(), runs: [chain(8, 6)] }} />);

      expect(fits.later.at(-1)).toMatchObject({ padding: 0.1, nodes: [{ id: "wave:0:6" }] });
    });

    it("fits the whole graph when it fits the panel", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [chain(2, 1)] }} />);

      expect(fits.first.at(-1)).toEqual({ padding: 0.1, nodes: undefined });
    });

    it("fits the newest run's box when no run is running or paused and the graph is wider than the panel", () => {
      narrow();
      render(<LaneDag dag={{ at: Date.now(), runs: [probe, { ...probe, runId: "dag_6" }] }} />);

      expect(fits.first.at(-1)).toEqual({ padding: 0.1, nodes: [{ id: "run:1" }] });
    });
  });
});
