import { useEffect } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LANE_SCROLLBACK } from "@/components/lane-xterm";
import { LaneWatch } from "@/components/lane-watch";
import { LoneLane, TaskWithLane } from "@/components/lane-view";
import type { TaskId } from "@/lib/bindings";
import { belowLg } from "@/lib/narrow";
import type { SupervisorScreen, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { FakeTerminal } from "@/test/fake-xterm";

/** While `on`, a lane's watch attaches at once, as one the supervisor serves does; otherwise the real watch runs. */
const liveWatch = vi.hoisted(() => ({ on: false }));

vi.mock("@/components/lane-watch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/lane-watch")>();
  return {
    LaneWatch: (props: Parameters<typeof actual.LaneWatch>[0]) => {
      useEffect(() => {
        if (liveWatch.on) props.onReady();
      }, []);
      return liveWatch.on ? <div role="group" aria-label={props.label} /> : <actual.LaneWatch {...props} />;
    },
  };
});

vi.mock("@xterm/xterm", async () => ({ Terminal: (await import("@/test/fake-xterm")).FakeTerminal }));
vi.mock("@xterm/addon-fit", async () => ({ FitAddon: (await import("@/test/fake-xterm")).FakeFitAddon }));

function streamOf(snapshot: SupervisorStatusSnapshot): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: status\ndata: ${JSON.stringify(snapshot)}\n\n`));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

type LaneScreen = SupervisorScreen | { error: string };

const snapshot = (screen: LaneScreen = { text: "$ npm test" }, at = Date.now()): SupervisorStatusSnapshot => ({
  at,
  status: [],
  quota: null,
  lanes: [
    {
      key: "ap-7-1",
      status: "working",
      task: 7,
      machine: "mac-mini",
      model: "claude-opus",
      ageMin: 12,
      progress: "writing the view",
      prUrl: "https://github.com/o/r/pull/9",
      screen,
    },
    { key: "solo", status: "paused", task: null, machine: "local", model: null, ageMin: 3, progress: null, screen: null },
    { key: "ap-9-1", status: "closed", task: 9, machine: "local", model: null, ageMin: 90, progress: null, screen: null },
  ],
  machines: [{ label: "mac-mini", state: "connected", version: null, sample: null }],
});

/**
 * Serves the status stream with `snapshot(screen)`, and refuses to let a lane be watched live, as a server that cannot
 * do so answers; returns the paths of the status requests and of the watches asked for.
 */
function followStatusRecordingPaths(screen?: LaneScreen, at?: number): { paths: string[]; watches: string[] } {
  const paths: string[] = [];
  const watches: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path.startsWith("/api/lanes/")) {
        watches.push(path);
        return new Response("Toodo API: not found.\n", { status: 404 });
      }
      paths.push(path);
      return streamOf(snapshot(screen, at));
    }),
  );
  return { paths, watches };
}

function Details({ task }: { task: number }) {
  return (
    <ul>
      <TaskWithLane task={task as TaskId}>
        <li>task details</li>
      </TaskWithLane>
    </ul>
  );
}

/** Lays the window out below `lg`, where a working lane shows in a tab of the task's details. */
function narrowWindow() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === belowLg,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

afterEach(() => {
  liveWatch.on = false;
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("TaskWithLane", () => {
  it("shows nothing beside a task no lane works on, following the status without watching", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const { paths } = followStatusRecordingPaths();
    render(<Details task={8} />);
    expect(screen.getByText("task details")).toBeInTheDocument();
    await vi.waitFor(() => expect(paths).toEqual(["/api/supervisor/status?watch=0"]));
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show lane details" })).toBeNull();
  });

  it("shows nothing beside a task whose lane is closed", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    render(
      <ul>
        <TaskWithLane task={9 as TaskId}>
          <li>task 9 details</li>
        </TaskWithLane>
        <TaskWithLane task={7 as TaskId}>
          <li>task 7 details</li>
        </TaskWithLane>
      </ul>,
    );
    // Task 7's working lane shows once the snapshot is in, by when task 9's closed lane has been seen.
    await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    expect(screen.getAllByRole("complementary")).toHaveLength(1);
    expect(screen.queryByRole("complementary", { name: "Lane ap-9-1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.getByText("task 9 details")).toBeVisible();
    expect(screen.getByText("task 7 details")).toBeVisible();
  });

  it("floats the working lane beside the task, watching the status until it is closed", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const { paths, watches } = followStatusRecordingPaths();
    render(<Details task={7} />);
    const panel = await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.getByText("task details")).toBeVisible();
    expect(panel.closest("ul")).toBeNull();
    const lane = within(panel).getByRole("region", { name: "Lane ap-7-1" });
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status"));
    expect(within(lane).getByText("Working")).toBeInTheDocument();
    expect(within(lane).getByText("mac-mini")).toBeInTheDocument();
    expect(within(lane).getByText("writing the view")).toBeInTheDocument();
    expect(within(lane).getByRole("link", { name: "Pull request" })).toHaveAttribute("href", "https://github.com/o/r/pull/9");
    expect(await within(lane).findByLabelText("Recent screen of ap-7-1")).toHaveTextContent("$ npm test");
    // The lane may not be watched live here, so its recent screen stays, with how old it is.
    await vi.waitFor(() => expect(watches).toEqual(["/api/lanes/ap-7-1/terminal/watch"]));
    await vi.waitFor(() => expect(within(lane).queryByRole("group", { name: "Live screen of ap-7-1" })).toBeNull());
    expect(within(lane).getByLabelText("Recent screen of ap-7-1")).toHaveTextContent("$ npm test");
    expect(within(lane).getByText(/^Screen as of .* ago$/)).toBeInTheDocument();
    expect(within(lane).queryByText(/^Updated/)).toBeNull();
    expect(within(lane).queryByText("Live")).toBeNull();

    fireEvent.click(within(panel).getByRole("button", { name: "Close lane" }));
    expect(screen.queryByRole("complementary", { name: "Lane ap-7-1" })).not.toBeInTheDocument();
    expect(screen.getByText("task details")).toBeVisible();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status?watch=0"));

    fireEvent.click(screen.getByRole("button", { name: "Show lane details" }));
    expect(await screen.findByRole("complementary", { name: "Lane ap-7-1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show lane details" })).toBeNull();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status"));
  });

  it("below lg opens on the Task tab and shows the working lane in a Lane tab, watching only while it shows", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    narrowWindow();
    const { paths } = followStatusRecordingPaths();
    render(<Details task={7} />);
    const laneTab = await screen.findByRole("tab", { name: "Lane" });
    const taskTab = screen.getByRole("tab", { name: "Task" });
    expect(taskTab).toHaveAttribute("aria-selected", "true");
    const details = screen.getByText("task details");
    expect(screen.getByRole("tabpanel", { name: "Task" })).toContainElement(details);
    expect(details).toBeVisible();
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(paths).toEqual(["/api/supervisor/status?watch=0"]);

    fireEvent.click(laneTab);
    expect(laneTab).toHaveAttribute("aria-selected", "true");
    const lane = within(screen.getByRole("tabpanel", { name: "Lane" })).getByRole("region", { name: "Lane ap-7-1" });
    expect(within(lane).getByText("writing the view")).toBeInTheDocument();
    expect(await within(lane).findByLabelText("Recent screen of ap-7-1")).toHaveTextContent("$ npm test");
    // The task stays mounted behind the Lane tab, so an edit in progress survives a look at the lane.
    expect(details).toBeInTheDocument();
    expect(details).not.toBeVisible();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status"));

    fireEvent.click(taskTab);
    expect(screen.getByText("task details")).toBe(details);
    expect(details).toBeVisible();
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).not.toBeInTheDocument();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status?watch=0"));
  });

  it("below lg shows a task whose lane is closed without tabs", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    narrowWindow();
    followStatusRecordingPaths();
    render(
      <ul>
        <TaskWithLane task={9 as TaskId}>
          <li>task 9 details</li>
        </TaskWithLane>
        <TaskWithLane task={7 as TaskId}>
          <li>task 7 details</li>
        </TaskWithLane>
      </ul>,
    );
    // Task 7's tabs show once the snapshot is in, by when task 9's closed lane has been seen.
    await screen.findByRole("tablist");
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
    expect(screen.getByRole("tabpanel", { name: "Task" })).toHaveTextContent("task 7 details");
    expect(screen.getByText("task 9 details")).toBeVisible();
  });
});

describe("LaneView screen", () => {
  it("shows a styled screen with the terminal's colors and styles on its background", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths({ text: "FAIL ok\n한글", styled: "\x1b[1;31mFAIL\x1b[0m \x1b[7mok\x1b[0m\n한글" });
    render(<Details task={7} />);
    const shown = await screen.findByLabelText("Recent screen of ap-7-1");
    expect(shown).toHaveStyle({ backgroundColor: "#282c34" });
    expect(within(shown).getByText("FAIL")).toHaveStyle({ color: "#cc6666", fontWeight: "700" });
    expect(within(shown).getByText("ok")).toHaveStyle({ color: "#282c34", backgroundColor: "#ffffff" });
    expect([within(shown).getByText("한").style.display, within(shown).getByText("한").style.width]).toEqual(["inline-block", "2ch"]);
    expect(shown).not.toHaveTextContent("\x1b");
  });
});

describe("LaneView status line", () => {
  const ageText = /^(Updated|Screen as of|Status as of)/;

  it("shows only the Live badge, with no age, while the stream is live and the status fresh", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    liveWatch.on = true;
    followStatusRecordingPaths();
    render(<Details task={7} />);
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText("Live")).toBeInTheDocument();
    expect(lane.queryByText(ageText)).toBeNull();
    expect(lane.queryByText(/^The supervisor has not reported/)).toBeNull();
  });

  it("keeps the stale warning beside the Live badge, with no age", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    liveWatch.on = true;
    followStatusRecordingPaths(undefined, Date.now() - 10 * 60_000);
    render(<Details task={7} />);
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText("Live")).toBeInTheDocument();
    const warning = lane.getByText(/^The supervisor has not reported for /);
    expect(warning).toHaveAttribute("role", "status");
    expect(warning).toHaveClass("text-destructive");
    expect(lane.queryByText(ageText)).toBeNull();
  });

  it("labels a recent screen's age as the screen's", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    render(<Details task={7} />);
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText(/^Screen as of .* ago$/)).toBeInTheDocument();
  });

  it("labels the age of a screen not yet read as the status's", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths({ error: "no pane" });
    render(<Details task={7} />);
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText(/^Status as of .* ago$/)).toBeInTheDocument();
  });

  it("labels the age of a lane that is not working as the status's", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    render(
      <ul>
        <LoneLane laneKey="solo" />
      </ul>,
    );
    expect(await screen.findByText(/^Status as of .* ago$/)).toBeInTheDocument();
  });
});

describe("LaneWatch history", () => {
  it("keeps a scrollback and scrolls it with the wheel, taking the wheel from xterm", () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    render(<LaneWatch laneKey="ap-7-1" label="Live screen" onReady={() => {}} onEnd={() => {}} />);
    const terminal = FakeTerminal.last!;
    const view = screen.getByRole("group", { name: "Live screen" });
    expect(terminal.options.scrollback).toBe(LANE_SCROLLBACK);

    terminal.buffer.active.baseY = 40;
    terminal.buffer.active.viewportY = 40;
    expect(fireEvent.wheel(view, { deltaY: -3, deltaMode: WheelEvent.DOM_DELTA_LINE })).toBe(false);
    expect(terminal.scrolled).toEqual([-3]);

    // At the bottom of the history the wheel goes on to the room.
    terminal.buffer.active.viewportY = 40;
    expect(fireEvent.wheel(view, { deltaY: 3, deltaMode: WheelEvent.DOM_DELTA_LINE })).toBe(true);
    expect(terminal.scrolled).toEqual([-3]);
  });
});

describe("LoneLane", () => {
  it("watches the status and says a lane that is not working has no screen read", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const { paths } = followStatusRecordingPaths();
    render(
      <ul>
        <LoneLane laneKey="solo" />
      </ul>,
    );
    // The region shows while the first snapshot is awaited, so wait for what only the snapshot brings.
    expect(await screen.findByText("Paused")).toBeInTheDocument();
    const lane = screen.getByRole("region", { name: "Lane solo" });
    expect(paths).toEqual(["/api/supervisor/status"]);
    expect(within(lane).getByText("Dori reads the screens of working lanes only.")).toBeInTheDocument();
  });
});
