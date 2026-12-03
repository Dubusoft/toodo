import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoneLane, TaskLaneDialog } from "@/components/lane-view";
import type { TaskId } from "@/lib/bindings";
import type { SupervisorScreen, SupervisorStatusSnapshot } from "@/lib/supervisor-status";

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

const snapshot = (screen: SupervisorScreen = { text: "$ npm test" }): SupervisorStatusSnapshot => ({
  at: Date.now(),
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

function followStatusRecordingPaths(screen?: SupervisorScreen): string[] {
  const paths: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      paths.push(path);
      return streamOf(snapshot(screen));
    }),
  );
  return paths;
}

function Details({ task }: { task: number }) {
  return (
    <ul>
      <TaskLaneDialog task={task as TaskId} />
      <li>task details</li>
    </ul>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("TaskLaneDialog", () => {
  it("shows nothing beside a task no lane works on, following the status without watching", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const paths = followStatusRecordingPaths();
    render(<Details task={8} />);
    expect(screen.getByText("task details")).toBeInTheDocument();
    await vi.waitFor(() => expect(paths).toEqual(["/api/supervisor/status?watch=0"]));
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  });

  it("shows nothing beside a task whose lane is closed", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    render(
      <ul>
        <TaskLaneDialog task={9 as TaskId} />
        <TaskLaneDialog task={7 as TaskId} />
      </ul>,
    );
    // Task 7's working lane shows once the snapshot is in, by when task 9's closed lane has been seen.
    await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    expect(screen.getAllByRole("complementary")).toHaveLength(1);
    expect(screen.queryByRole("complementary", { name: "Lane ap-9-1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  });

  it("floats the working lane beside the task, watching the status until it is closed", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const paths = followStatusRecordingPaths();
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

    fireEvent.click(within(panel).getByRole("button", { name: "Close lane" }));
    expect(screen.queryByRole("complementary", { name: "Lane ap-7-1" })).not.toBeInTheDocument();
    expect(screen.getByText("task details")).toBeVisible();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status?watch=0"));
  });

  it("on a phone opens the working lane from a button in the details, over them", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 63.99rem)",
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const paths = followStatusRecordingPaths();
    render(<Details task={7} />);
    const open = await screen.findByRole("button", { name: "Lane working - view" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(paths).toEqual(["/api/supervisor/status?watch=0"]);

    fireEvent.click(open);
    const sheet = screen.getByRole("dialog", { name: "Lane ap-7-1" });
    expect(within(sheet).getByRole("region", { name: "Lane ap-7-1" })).toBeInTheDocument();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status"));

    fireEvent.click(within(sheet).getByRole("button", { name: "Close lane" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Lane working - view" })).toBeInTheDocument();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status?watch=0"));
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

describe("LoneLane", () => {
  it("watches the status and says a lane that is not working has no screen read", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const paths = followStatusRecordingPaths();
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
