import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentStatus, agentLanes } from "@/components/agent-status";
import { useDoriConnected } from "@/components/dori-config-panel";
import type { ChatThread, Task, Workspace } from "@/lib/bindings";
import { useChatThreads, useTasks, useWorkspaces } from "@/lib/queries";
import type { SupervisorClosedLane, SupervisorLane, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { useSupervisorStatus } from "@/web/supervisor-status";

vi.mock("@/web/supervisor-status", () => ({ useSupervisorStatus: vi.fn() }));
vi.mock("@/lib/queries", async (original) => ({
  ...(await original<typeof import("@/lib/queries")>()),
  useChatThreads: vi.fn(),
  useTasks: vi.fn(),
  useWorkspaces: vi.fn(),
}));
vi.mock("@/components/dori-config-panel", async (original) => ({
  ...(await original<typeof import("@/components/dori-config-panel")>()),
  useDoriConnected: vi.fn(),
}));

function lane(key: string, overrides: Partial<SupervisorLane> = {}): SupervisorLane {
  return { key, status: "working", task: null, machine: "local", model: null, ageMin: 5, progress: null, screen: null, ...overrides };
}

function snapshot(lanes: SupervisorLane[], recentClosed?: SupervisorClosedLane[]): SupervisorStatusSnapshot {
  return {
    at: Date.now(),
    status: [],
    quota: null,
    lanes,
    ...(recentClosed === undefined ? {} : { recentClosed }),
    machines: [
      { label: "local", state: "connected", version: null, sample: null },
      { label: "mac-mini", name: "Studio", state: "offline", version: null, sample: null },
    ],
  };
}

function archived(key: string, closedAt: number, overrides: Partial<SupervisorLane> = {}): SupervisorClosedLane {
  return { ...lane(key, overrides), status: "closed", closedAt };
}

function waitingThread(taskId: number): ChatThread {
  return { id: taskId * 10, channelId: 1, title: "", taskId, awaitingAt: 1000, lastMessageAt: null } as ChatThread;
}

const toodo = { id: 1, name: "toodo" } as Workspace;
const task = (id: number, title: string) => ({ id, workspaceId: 1, title }) as Task;

function show(state: { snapshot: SupervisorStatusSnapshot | null; error?: string | null }, threads: ChatThread[] = []) {
  vi.mocked(useSupervisorStatus).mockReturnValue({ snapshot: state.snapshot, error: state.error ?? null });
  vi.mocked(useChatThreads).mockReturnValue({ data: threads } as ReturnType<typeof useChatThreads>);
  const handlers = {
    onSelectTask: vi.fn(),
    onOpenLane: vi.fn(),
    onOpenChat: vi.fn(),
    onShowTimeline: vi.fn(),
    onShowLiveScreens: vi.fn(),
  };
  render(<AgentStatus selectedTask={null} {...handlers} />);
  return handlers;
}

beforeEach(() => {
  vi.mocked(useDoriConnected).mockReturnValue(true);
  vi.mocked(useWorkspaces).mockReturnValue({ data: [toodo] } as ReturnType<typeof useWorkspaces>);
  vi.mocked(useTasks).mockReturnValue({ data: [task(7, "Add the agents page"), task(8, "Fix login")] } as ReturnType<typeof useTasks>);
});

describe("agentLanes", () => {
  it("puts lanes awaiting an answer first, then blocked, claimed, and working ones, each the latest report first", () => {
    const report = (at: number, kind = "progress") => ({ kind, text: "", at });
    const lanes = agentLanes(
      snapshot([
        lane("working-old", { report: report(100) }),
        lane("working-new", { report: report(300) }),
        lane("working-silent"),
        lane("claimed", { status: "done-claimed", report: report(50) }),
        lane("paused", { status: "paused", report: report(10) }),
        lane("reported-blocked", { report: report(200, "blocked") }),
        lane("not-done", { status: "not-done", report: report(20) }),
        lane("asking", { task: 9, report: report(1) }),
        lane("closed", { status: "closed", report: report(5) }),
        lane("verified", { status: "verified-done", report: report(6) }),
      ]),
      [waitingThread(9), { ...waitingThread(12), awaitingAt: null }],
    );

    expect(lanes.open.map(({ lane, standing }) => [lane.key, standing])).toEqual([
      ["asking", "answer"],
      ["reported-blocked", "blocked"],
      ["not-done", "blocked"],
      ["paused", "blocked"],
      ["claimed", "claimed"],
      ["working-new", "working"],
      ["working-old", "working"],
      ["working-silent", "working"],
    ]);
    expect(lanes.finished.map((finished) => finished.key)).toEqual(["verified", "closed"]);
  });

  it("counts an open lane whose screen shows a question or approval prompt as awaiting an answer, before any other standing", () => {
    const lanes = agentLanes(
      snapshot([
        lane("working"),
        lane("prompt", { asking: true }),
        lane("paused-prompt", { status: "paused", asking: true, report: { kind: "blocked", text: "", at: 1 } }),
        lane("closed-prompt", { status: "closed", asking: true }),
      ]),
      [],
    );

    expect(lanes.open.map(({ lane, standing }) => [lane.key, standing])).toEqual([
      ["paused-prompt", "answer"],
      ["prompt", "answer"],
      ["working", "working"],
    ]);
    expect(lanes.finished.map((finished) => finished.key)).toEqual(["closed-prompt"]);
  });

  it("adds the archived lanes not listed to the finished ones, the latest finished first: closed, else reported", () => {
    const lanes = agentLanes(
      snapshot(
        [
          lane("working"),
          lane("verified", { status: "verified-done", report: { kind: "done", text: "", at: 250 } }),
          lane("listed-closed", { status: "closed", closedAt: 400, report: { kind: "done", text: "", at: 50 } }),
        ],
        [
          // Reported after another lane closed, but closed before it: the close time decides.
          archived("archived-old", 100, { report: { kind: "done", text: "", at: 900 } }),
          archived("archived-new", 300),
          archived("archived-tie-b", 200),
          archived("archived-tie-a", 200),
          // Listed in the snapshot too: the listed lane wins.
          archived("listed-closed", 1),
        ],
      ),
      [],
    );

    expect(lanes.open.map(({ lane }) => lane.key)).toEqual(["working"]);
    expect(lanes.finished.map((finished) => finished.key)).toEqual([
      "listed-closed",
      "archived-new",
      "verified",
      "archived-tie-a",
      "archived-tie-b",
      "archived-old",
    ]);
  });
});

describe("AgentStatus", () => {
  it("follows the Dori status without counting as a watcher", () => {
    show({ snapshot: null });

    expect(useSupervisorStatus).toHaveBeenCalledWith(true, { watch: false });
    expect(screen.getByText("Checking agents...")).toHaveAttribute("role", "status");
  });

  it("shows a card per open lane with its task, workspace, machine, and latest report, and opens it", () => {
    const handlers = show(
      {
        snapshot: snapshot([
          lane("ap-7-1", { task: 7, machine: "mac-mini", progress: "old line", report: { kind: "result", text: "수정안이 자동 검사를 통과했습니다.", at: Date.now() - 120_000, state: { stage: "pr-open", checks: "passed" } } }),
          lane("ap-8-1", { task: 8, progress: "Reading the code" }),
          lane("solo", { status: "paused" }),
        ]),
      },
      [waitingThread(8)],
    );

    const cards = within(screen.getByRole("list", { name: "Agents at work" })).getAllByRole("listitem");
    expect(cards.map((card) => card.getAttribute("data-lane"))).toEqual(["ap-8-1", "solo", "ap-7-1"]);
    const [asking, solo, working] = cards;
    expect(asking).toHaveTextContent("#8 Fix login");
    expect(within(asking).getByText("Needs answer")).toBeInTheDocument();
    expect(asking).toHaveTextContent("Reading the code");
    expect(working).toHaveTextContent("#7 Add the agents page");
    expect(working).toHaveTextContent("toodo · Studio");
    expect(within(working).getByRole("img", { name: "Offline" })).toBeInTheDocument();
    expect(working).toHaveTextContent("The fix passed its checks.");
    expect(working).not.toHaveTextContent("old line");
    expect(working.querySelector("time")).not.toBeNull();
    expect(solo).toHaveTextContent("solo");
    expect(solo).toHaveTextContent("No report yet");

    fireEvent.click(within(working).getByRole("button"));
    expect(handlers.onOpenLane).toHaveBeenLastCalledWith(expect.objectContaining({ key: "ap-7-1", task: 7 }));
    fireEvent.click(within(solo).getByRole("button"));
    expect(handlers.onOpenLane).toHaveBeenLastCalledWith(expect.objectContaining({ key: "solo", task: null }));
    expect(handlers.onSelectTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "View timeline" }));
    expect(handlers.onShowTimeline).toHaveBeenCalled();
  });

  it("explains an empty board, offers the chat and the timeline, and lists recently finished lanes muted", () => {
    const handlers = show({ snapshot: snapshot([lane("ap-7-1", { task: 7, status: "verified-done" })]) });

    expect(screen.getByText("No agent is working right now.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Agents at work" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Agents at work" })).not.toBeInTheDocument();
    const finished = screen.getByRole("list", { name: "Recently finished" });
    expect(finished).toHaveTextContent("#7 Add the agents page");
    fireEvent.click(screen.getByRole("button", { name: "Give Dori work in chat" }));
    expect(handlers.onOpenChat).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "View timeline" }));
    expect(handlers.onShowTimeline).toHaveBeenCalled();
  });

  it("heads the running lanes above the finished ones, and says when none finished lately", () => {
    show({ snapshot: snapshot([lane("ap-7-1", { task: 7 })]) });

    const headings = screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(headings).toEqual(["Agents at work", "Recently finished"]);
    expect(screen.getByRole("list", { name: "Agents at work" })).toHaveTextContent("#7 Add the agents page");
    expect(screen.queryByRole("list", { name: "Recently finished" })).not.toBeInTheDocument();
    expect(screen.getByText("No recently finished lanes.")).toBeInTheDocument();
  });

  it("lists the archived lanes under the finished heading with the time they closed, and opens the one clicked", () => {
    const closedAt = Date.now() - 3_600_000;
    const handlers = show({
      snapshot: snapshot([], [archived("ap-8-1", closedAt, { task: 8, report: { kind: "done", text: "", at: closedAt - 600_000 } })]),
    });

    expect(screen.getByText("No agent is working right now.")).toBeInTheDocument();
    const [card] = within(screen.getByRole("list", { name: "Recently finished" })).getAllByRole("listitem");
    expect(card).toHaveTextContent("#8 Fix login");
    expect(card!.querySelector("time")).toHaveAttribute("dateTime", new Date(closedAt).toISOString());
    // The archived lane's task may be older than the loaded pages, so it is fetched with the others.
    expect(vi.mocked(useTasks).mock.lastCall?.[0]).toContain(8);

    fireEvent.click(within(card!).getByRole("button"));
    expect(handlers.onOpenLane).toHaveBeenCalledWith(expect.objectContaining({ key: "ap-8-1", status: "closed", task: 8 }));
    expect(handlers.onSelectTask).not.toHaveBeenCalled();
  });

  it("says a lane closed with a plain done report closed without a result, not that it waits for a check", () => {
    show({ snapshot: snapshot([], [archived("ap-8-1", Date.now() - 60_000, { task: 8, report: { kind: "done", text: "", at: 1 } })]) });

    const card = screen.getByRole("list", { name: "Recently finished" });
    expect(card).toHaveTextContent("Closed without a result report.");
    expect(card).not.toHaveTextContent("Waiting for completion check");
  });

  it("keeps the report line of a closed lane whose result reached a final stage", () => {
    const report = { kind: "result", text: "", at: 1, state: { stage: "merged" } };
    show({ snapshot: snapshot([], [archived("ap-8-1", Date.now() - 60_000, { task: 8, report })]) });

    expect(screen.getByRole("list", { name: "Recently finished" })).toHaveTextContent("Merged.");
  });

  it("keeps the report line of an open lane that claimed to be done", () => {
    show({ snapshot: snapshot([lane("ap-7-1", { task: 7, status: "done-claimed", report: { kind: "done", text: "", at: 1 } })]) });

    const card = screen.getByRole("list", { name: "Agents at work" });
    expect(card).toHaveTextContent("Waiting for completion check");
    expect(card).not.toHaveTextContent("Closed without a result report.");
  });

  it("says what a working lane is doing now, from its conversation's newest item, with the time it was seen", () => {
    const seen = Date.now() - 120_000;
    const report = { kind: "milestone", text: "", at: seen - 3_600_000 };
    show({
      snapshot: snapshot([
        lane("ap-7-1", { task: 7, progress: "old line", report, activity: { doing: "reading", text: "Lane view layout", at: seen } }),
        lane("ap-8-1", { task: 8, report, activity: { doing: "writing", text: "The chip now sits by the title.", at: seen } }),
      ]),
    });

    const list = screen.getByRole("list", { name: "Agents at work" });
    const tool = list.querySelector<HTMLElement>('[data-lane="ap-7-1"]')!;
    expect(tool).toHaveTextContent("Reading files · Lane view layout");
    expect(tool).not.toHaveTextContent("Progress updated");
    expect(tool).not.toHaveTextContent("old line");
    expect(tool.querySelector("time")).toHaveAttribute("dateTime", new Date(seen).toISOString());
    const reply = list.querySelector<HTMLElement>('[data-lane="ap-8-1"]')!;
    expect(within(reply).getByText("The chip now sits by the title.")).toBeInTheDocument();
    expect(reply).not.toHaveTextContent("Writing a reply");
  });

  it("keeps the chip and the report line of a lane that waits on an answer or reported a block, whatever it did last", () => {
    const activity = { doing: "running", text: "Unit tests", at: Date.now() };
    show(
      {
        snapshot: snapshot([
          lane("ap-8-1", { task: 8, report: { kind: "milestone", text: "", at: 1 }, activity }),
          lane("ap-7-1", { task: 7, report: { kind: "blocked", text: "", at: 1 }, activity }),
        ]),
      },
      [waitingThread(8)],
    );

    const list = screen.getByRole("list", { name: "Agents at work" });
    const asking = list.querySelector<HTMLElement>('[data-lane="ap-8-1"]')!;
    expect(within(asking).getByText("Needs answer")).toBeInTheDocument();
    expect(asking).toHaveTextContent("Progress updated");
    const blocked = list.querySelector<HTMLElement>('[data-lane="ap-7-1"]')!;
    expect(within(blocked).getByText("Blocked")).toBeInTheDocument();
    expect(blocked).toHaveTextContent("Lead is checking");
    for (const card of [asking, blocked]) expect(card).not.toHaveTextContent("Unit tests");
  });

  it("puts the chip and the time in the title's row, and the line in a row of its own under it", () => {
    const at = Date.now() - 300_000;
    show({ snapshot: snapshot([lane("ap-8-1", { task: 8, report: { kind: "milestone", text: "", at } })]) }, [waitingThread(8)]);

    const card = within(screen.getByRole("list", { name: "Agents at work" })).getByRole("listitem");
    const titleRow = within(card).getByText("#8 Fix login").parentElement!;
    expect(within(titleRow).getByText("Needs answer")).toBeInTheDocument();
    expect(titleRow.querySelector("time")).toHaveAttribute("dateTime", new Date(at).toISOString());
    expect(titleRow).not.toHaveTextContent("Progress updated");
    expect(within(card).getByText("Progress updated").parentElement).toBe(within(card).getByRole("button"));
  });

  it("shows why the status cannot be read", () => {
    show({ snapshot: null, error: "The stream ended." });

    expect(screen.getByRole("alert")).toHaveTextContent("The stream ended.");
    expect(screen.queryByText("Checking agents...")).not.toBeInTheDocument();
  });

  it("is named Agents and opens the live screens of the working lanes", () => {
    const handlers = show({ snapshot: snapshot([lane("ap-7-1", { task: 7 })]) });

    expect(screen.getByRole("region", { name: "Agents" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Live screens" }));
    expect(handlers.onShowLiveScreens).toHaveBeenCalled();
    expect(handlers.onSelectTask).not.toHaveBeenCalled();
  });
});
