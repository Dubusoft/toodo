import { useEffect, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentStatus, agentLanes } from "@/components/agent-status";
import { useDoriConnected } from "@/components/dori-config-panel";
import type { ChatThread, Task, Workspace } from "@/lib/bindings";
import { laneScreenRequest, settleLaneScreenRequest, showLaneScreen } from "@/lib/lane-screen";
import { useChatThreads, useTasks, useWorkspaces } from "@/lib/queries";
import type { SupervisorClosedLane, SupervisorLane, SupervisorLaneDag, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
import { en } from "@/locales/en";
import { useSupervisorStatus } from "@/web/supervisor-status";

vi.mock("@/web/supervisor-status", async (original) => ({
  ...(await original<typeof import("@/web/supervisor-status")>()),
  useSupervisorStatus: vi.fn(),
}));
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

/** Lays the window out as a phone's, narrower than the md breakpoint (and so the xl one too). */
function phoneWindow() {
  const phone = ["(max-width: 47.99rem)", "(max-width: 79.99rem)"];
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone.includes(query),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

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
const task = (id: number, title: string) => ({ id, workspaceId: 1, title, status: "in_progress", dependsOn: [], wait: null }) as unknown as Task;

/**
 * Shows the Agents page with the status `state`, the chat `threads`, and the lane `laneKey` the address names;
 * `showLane` shows it again with another lane named, as the address changing does, and `unmount` closes it.
 */
function show(
  state: { snapshot: SupervisorStatusSnapshot | null; error?: string | null },
  threads: ChatThread[] = [],
  laneKey: string | null = null,
) {
  vi.mocked(useSupervisorStatus).mockReturnValue({ snapshot: state.snapshot, error: state.error ?? null });
  vi.mocked(useChatThreads).mockReturnValue({ data: threads } as ReturnType<typeof useChatThreads>);
  const handlers = {
    onSelectLane: vi.fn(),
    onSelectTask: vi.fn(),
    onOpenTask: vi.fn(),
    onOpenChat: vi.fn(),
    onShowTimeline: vi.fn(),
  };
  // A lane's view opens on its conversation, read through the query client; signed out, as here, no request goes out.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (key: string | null): ReactNode => (
    <QueryClientProvider client={queryClient}>
      <AgentStatus laneKey={key} selectedTask={null} {...handlers} />
    </QueryClientProvider>
  );
  const { rerender, unmount } = render(page(laneKey));
  return { ...handlers, showLane: (key: string | null) => rerender(page(key)), unmount };
}

/** The list column: the page's heading and what is listed under it, apart from the lane shown beside it. */
function listColumn(): HTMLElement {
  // Found while a phone hides it behind the lane, too. The heading shares its row with Open lane.
  return screen.getByRole("heading", { hidden: true, level: 2, name: "Agents" }).parentElement!.parentElement!;
}

/** The card button of lane `key` in the list. */
function cardOf(key: string): HTMLElement {
  return within(listColumn().querySelector<HTMLElement>(`[data-lane="${key}"]`)!).getByRole("button");
}

/** Lane `key`'s live screen, once its view's Terminal is opened: the view opens on the lane's conversation. */
async function liveScreen(key: string) {
  const view = screen.getByRole("region", { name: `Lane ${key}` });
  fireEvent.click(within(view).getByRole("radio", { name: en.details.lane.terminalDebug }));
  return within(view).findByRole("group", { name: `Live screen of ${key}` });
}

/** The lane screen's line of its task, the button that unfolds the task's details. */
function summary(): HTMLElement {
  return within(screen.getByRole("heading", { level: 3 })).getByRole("button");
}

/** The task's details under the lane screen's top row, found while folded too. */
function taskDetails(): HTMLElement {
  return document.getElementById(summary().getAttribute("aria-controls")!)!;
}

beforeEach(() => {
  vi.mocked(useDoriConnected).mockReturnValue(true);
  vi.mocked(useWorkspaces).mockReturnValue({ data: [toodo] } as ReturnType<typeof useWorkspaces>);
  vi.mocked(useTasks).mockReturnValue({ data: [task(7, "Add the agents page"), task(8, "Fix login")] } as ReturnType<typeof useTasks>);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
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
        lane("needs-sign-in", { modelStop: "login", report: report(250) }),
        lane("not-done", { status: "not-done", report: report(20) }),
        lane("asking", { task: 9, report: report(1) }),
        lane("closed", { status: "closed", report: report(5) }),
        lane("verified", { status: "verified-done", report: report(6) }),
      ]),
      [waitingThread(9), { ...waitingThread(12), awaitingAt: null }],
    );

    expect(lanes.open.map(({ lane, standing }) => [lane.key, standing])).toEqual([
      ["asking", "answer"],
      ["needs-sign-in", "blocked"],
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
  it("follows the Dori status without counting as a watcher while a phone shows the list alone", () => {
    phoneWindow();
    show({ snapshot: null });

    expect(useSupervisorStatus).toHaveBeenCalledWith(true, { watch: false });
    expect(useSupervisorStatus).not.toHaveBeenCalledWith(true, { watch: true });
    expect(screen.getByText("Checking agents...")).toHaveAttribute("role", "status");
  });

  it("shows a card per open lane with its task, workspace, machine, and latest report, and opens it", () => {
    const handlers = show(
      {
        snapshot: snapshot([
          lane("ap-7-1", { task: 7, machine: "mac-mini", progress: "old line", report: { kind: "milestone", text: "진행 단계 갱신", at: Date.now() - 120_000 } }),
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
    expect(working).toHaveTextContent("Progress updated");
    expect(working).not.toHaveTextContent("old line");
    expect(working.querySelector("time")).not.toBeNull();
    expect(solo).toHaveTextContent("solo");
    expect(solo).toHaveTextContent("No report yet");

    fireEvent.click(within(working).getByRole("button"));
    expect(handlers.onSelectLane).toHaveBeenLastCalledWith("ap-7-1");
    fireEvent.click(within(solo).getByRole("button"));
    expect(handlers.onSelectLane).toHaveBeenLastCalledWith("solo");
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

    const headings = within(listColumn()).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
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
    expect(handlers.onSelectLane).toHaveBeenCalledWith("ap-8-1");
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

  it("is named Agents and offers no separate live screens", () => {
    const handlers = show({ snapshot: snapshot([lane("ap-7-1", { task: 7 })]) });

    expect(screen.getByRole("region", { name: "Agents" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Live screens" })).toBeNull();
    expect(handlers.onSelectTask).not.toHaveBeenCalled();
  });
});

describe("AgentStatus: a lane opened in a workspace without a task", () => {
  const direct = lane("ws-1-0123456789", { webManual: true, workspace: 1 });

  beforeEach(() => {
    vi.mocked(useTasks).mockReturnValue({ data: [] } as unknown as ReturnType<typeof useTasks>);
    vi.mocked(useWorkspaces).mockReturnValue({ data: [toodo] } as ReturnType<typeof useWorkspaces>);
    vi.mocked(useDoriConnected).mockReturnValue(true);
  });
  afterEach(() => settleLaneScreenRequest(direct.key));

  it("is named by its workspace, in the list and on its screen, where files can be attached and nothing says it works", () => {
    const { unmount } = show({ snapshot: snapshot([direct]) });
    const card = cardOf(direct.key);
    expect(card).toHaveTextContent(en.app.openLane.lane);
    expect(card).toHaveTextContent("toodo");
    expect(card).toHaveTextContent(en.app.openLane.quiet);
    unmount();
    show({ snapshot: snapshot([direct]) }, [], direct.key);
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent(`${en.app.openLane.lane} · toodo`);
    expect(screen.getByRole("button", { name: en.details.lane.conversation.attach })).toBeInTheDocument();
    expect(screen.queryByText(en.details.lane.conversation.emptyWorking)).toBeNull();
  });

  it("shows its conversation to type in at once, and keeps what was typed once the status lists it", () => {
    showLaneScreen({ laneKey: direct.key, task: null, start: true, workspace: 1 });
    const { showLane } = show({ snapshot: snapshot([]) }, [], direct.key);
    const input = screen.getByRole("combobox", { name: en.details.lane.conversation.message(direct.key) });
    expect(input).toHaveFocus();
    input.textContent = "Fix the header";
    fireEvent.input(input);
    vi.mocked(useSupervisorStatus).mockReturnValue({ snapshot: snapshot([direct]), error: null });
    showLane(direct.key);
    expect(screen.getByRole("button", { name: "End lane" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: en.details.lane.conversation.message(direct.key) })).toHaveTextContent("Fix the header");
  });

  it("has no composer once it closed, as no lane continues it", () => {
    show({ snapshot: snapshot([], [archived(direct.key, 2000, { workspace: 1 })]) }, [], direct.key);
    expect(screen.getByText(en.details.lane.closedDirectNote)).toBeInTheDocument();
    expect(document.querySelector("[contenteditable]")).toBeNull();
  });

  describe("once its work was recorded on tasks", () => {
    const recorded = archived(direct.key, 2000, { workspace: 1, recordedTasks: [21, 22] });

    beforeEach(() => {
      vi.mocked(useTasks).mockReturnValue({ data: [task(21, "Fix the header"), task(22, "Tidy the footer")] } as ReturnType<typeof useTasks>);
    });

    it("is named by the first of them in the list, which loads them all", () => {
      show({ snapshot: snapshot([], [recorded]) });
      expect(cardOf(direct.key)).toHaveTextContent("#21 Fix the header");
      expect(cardOf(direct.key)).not.toHaveTextContent(en.app.openLane.lane);
      expect(useTasks).toHaveBeenCalledWith(expect.arrayContaining([21, 22]));
    });

    it("is headed by the first even when opened from another, stays read only, and opens the others over it", () => {
      showLaneScreen({ laneKey: direct.key, task: 22 as Task["id"], start: false });
      const { onSelectTask } = show({ snapshot: snapshot([], [recorded]) }, [], direct.key);
      const heading = within(screen.getByRole("heading", { level: 3 })).getByRole("button");
      expect(heading).toHaveTextContent("#21 Fix the header");
      expect(heading).toHaveTextContent(en.app.agents.moreRecorded(1));
      expect(screen.getByText(en.details.lane.closedDirectNote)).toBeInTheDocument();

      fireEvent.click(heading);
      const others = within(screen.getByRole("list", { name: en.app.agents.alsoRecorded }));
      expect(others.getAllByRole("listitem")).toHaveLength(1);
      fireEvent.click(others.getByRole("button", { name: en.tasks.openLinkedTask("#22") }));
      expect(onSelectTask).toHaveBeenCalledWith(22);
    });
  });
});

describe("AgentStatus: the lane screen", () => {
  const lanes = [
    lane("ap-7-1", { task: 7, screen: { text: "$ npm test" } }),
    lane("ap-8-1", { task: 8 }),
    lane("solo"),
    lane("ap-9-1", { status: "closed", task: 9 }),
  ];

  beforeEach(() => {
    vi.mocked(useTasks).mockReturnValue({
      data: [task(6, "Start the work"), task(7, "Add the work page"), task(8, "Fix login"), task(9, "Old work")],
    } as ReturnType<typeof useTasks>);
  });

  afterEach(() => {
    for (const key of ["ap-6-1", "ap-6-2"]) settleLaneScreenRequest(key);
  });

  it("shows the list alone on a wide window while no lane is named, without watching", () => {
    show({ snapshot: snapshot(lanes) });

    expect(listColumn()).toBeVisible();
    expect(within(listColumn()).getAllByRole("listitem").map((card) => card.getAttribute("data-lane"))).toEqual([
      "ap-7-1",
      "ap-8-1",
      "solo",
      "ap-9-1",
    ]);
    expect(screen.queryByRole("region", { name: /^Lane / })).toBeNull();
    expect(screen.queryByRole("button", { name: en.app.agents.title })).toBeNull();
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: false });
  });

  it("asks for the lane of the card clicked, and shows its screen in the list's place, watching the status", async () => {
    const { onSelectLane, showLane } = show({ snapshot: snapshot(lanes) });

    fireEvent.click(cardOf("ap-7-1"));
    expect(onSelectLane).toHaveBeenLastCalledWith("ap-7-1");
    showLane("ap-7-1");
    expect(screen.queryByRole("heading", { level: 2, name: "Agents" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { level: 3, name: /#7 Add the work page/ })).toBeInTheDocument();
    expect(await liveScreen("ap-7-1")).toBeInTheDocument();
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: true });
  });

  it("goes back to the list from the lane screen, where the list was scrolled", () => {
    const { onSelectLane, showLane } = show({ snapshot: snapshot(lanes) });
    const scroller = listColumn().parentElement!;
    scroller.scrollTop = 120;
    fireEvent.click(cardOf("ap-8-1"));
    showLane("ap-8-1");

    const back = screen.getByRole("button", { name: en.app.agents.title });
    expect(back).toHaveClass("min-h-11");
    fireEvent.click(back);
    expect(onSelectLane).toHaveBeenLastCalledWith(null);
    showLane(null);
    expect(listColumn()).toBeVisible();
    expect(listColumn().parentElement).not.toBe(scroller);
    expect(listColumn().parentElement!.scrollTop).toBe(120);
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: false });
  });

  it("heads the lane with its task in one line that unfolds the task's details and folds them again", () => {
    show({ snapshot: snapshot(lanes) }, [], "ap-8-1");
    const line = summary();
    expect(line).toHaveTextContent("#8 Fix login");
    expect(line).toHaveAttribute("aria-expanded", "false");
    // Folded, the details stay mounted, so that an edit in progress survives folding them.
    const details = within(taskDetails()).getByText("Fix login");
    expect(details).not.toBeVisible();

    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(details).toBeVisible();

    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "false");
    expect(within(taskDetails()).getByText("Fix login")).toBe(details);
    expect(details).not.toBeVisible();
  });

  it("heads a lane with no task with its key, which unfolds nothing", () => {
    show({ snapshot: snapshot(lanes) }, [], "solo");

    const heading = screen.getByRole("heading", { level: 3, name: /solo/ });
    expect(within(heading).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("region", { name: en.details.sheet.title, hidden: true })).toBeNull();
    expect(screen.getByRole("region", { name: "Lane solo" })).toBeInTheDocument();
  });

  it("follows the lane the address names", () => {
    const { showLane } = show({ snapshot: snapshot(lanes) }, [], "ap-8-1");
    expect(screen.getByRole("region", { name: "Lane ap-8-1" })).toBeInTheDocument();

    showLane("ap-7-1");
    expect(screen.getByRole("region", { name: "Lane ap-7-1" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Lane ap-8-1" })).toBeNull();
    expect(summary()).toHaveTextContent("#7 Add the work page");
    expect(within(taskDetails()).queryByText("Fix login")).toBeNull();
  });

  it("shows a finished lane read only, with no composer or live screen, on a phone the same way", () => {
    const closedAt = Date.now() - 60_000;
    const state = { snapshot: snapshot(lanes, [archived("ap-5-1", closedAt, { task: 9 })]) };
    const { showLane, unmount } = show(state, [], "ap-9-1");

    const view = screen.getByRole("region", { name: "Lane ap-9-1" });
    expect(within(view).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
    expect(within(view).queryByRole("radio", { name: en.details.lane.terminalDebug })).toBeNull();
    expect(within(view).queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("group", { name: "Live screen of ap-9-1" })).toBeNull();
    expect(summary()).toHaveTextContent("#9 Old work");
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: true });

    // An archived lane, listed only among the recently closed ones, opens the same way.
    showLane("ap-5-1");
    const archivedView = screen.getByRole("region", { name: "Lane ap-5-1" });
    expect(within(archivedView).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();

    unmount();
    phoneWindow();
    show(state, [], "ap-9-1");
    expect(screen.getByRole("button", { name: en.app.agents.title })).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(within(screen.getByRole("region", { name: "Lane ap-9-1" })).getByText(en.details.lane.closedConversationNote)).toBeVisible();
  });

  it("shows a lane the status does not hold at all as a closed one, headed by its key", () => {
    show({ snapshot: snapshot(lanes) }, [], "gone");

    expect(screen.getByRole("heading", { level: 3, name: /gone/ })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Lane gone" })).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
  });

  it("heads a lane the status does not hold with the task a request to show it named", () => {
    showLaneScreen({ laneKey: "ap-6-1", task: 6, start: false });
    show({ snapshot: snapshot(lanes) }, [], "ap-6-1");

    expect(vi.mocked(useTasks).mock.calls.some(([ids]) => ids?.includes(6))).toBe(true);
    expect(summary()).toHaveTextContent("#6 Start the work");
    expect(screen.getByRole("region", { name: "Lane ap-6-1" })).toBeInTheDocument();
  });

  it("says a lane a Start opened is starting until it works, then takes control of its terminal once", () => {
    showLaneScreen({ laneKey: "ap-6-1", task: 6, start: true });
    const { showLane } = show({ snapshot: snapshot(lanes) }, [], "ap-6-1");
    expect(screen.getByText(en.details.lane.preparing)).toBeInTheDocument();
    expect(summary()).toHaveTextContent("#6 Start the work");
    expect(laneScreenRequest("ap-6-1")).toBeDefined();

    vi.mocked(useSupervisorStatus).mockReturnValue({
      snapshot: snapshot([...lanes, lane("ap-6-1", { task: 6, webManual: true })]),
      error: null,
    });
    showLane("ap-6-1");
    expect(screen.queryByText(en.details.lane.preparing)).toBeNull();
    const view = screen.getByRole("region", { name: "Lane ap-6-1" });
    expect(within(view).getByRole("radio", { name: en.details.lane.terminalDebug })).toBeChecked();
    expect(laneScreenRequest("ap-6-1")).toBeUndefined();
  });

  it("settles a Start whose lane finished before it worked, and shows the lane finished", () => {
    showLaneScreen({ laneKey: "ap-6-2", task: 6, start: true });
    show({ snapshot: snapshot([...lanes, lane("ap-6-2", { task: 6, status: "closed" })]) }, [], "ap-6-2");

    expect(screen.queryByText(en.details.lane.preparing)).toBeNull();
    expect(within(screen.getByRole("region", { name: "Lane ap-6-2" })).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
    expect(laneScreenRequest("ap-6-2")).toBeUndefined();
  });

  it("keeps a lane claimed done live until it closes, then shows it read only", async () => {
    const claimed = lane("ap-8-1", { status: "done-claimed", task: 8 });
    const { showLane } = show({ snapshot: snapshot([lane("ap-7-1", { task: 7 }), claimed]) }, [], "ap-8-1");
    const view = screen.getByRole("region", { name: "Lane ap-8-1" });
    expect(within(view).getByText(en.app.machines.laneStatus["done-claimed"])).toBeInTheDocument();
    expect(await liveScreen("ap-8-1")).toBeInTheDocument();

    vi.mocked(useSupervisorStatus).mockReturnValue({
      snapshot: snapshot([lane("ap-7-1", { task: 7 }), { ...claimed, status: "closed" }]),
      error: null,
    });
    showLane("ap-8-1");
    const closed = screen.getByRole("region", { name: "Lane ap-8-1" });
    expect(within(closed).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Live screen of ap-8-1" })).toBeNull();
  });

  it("tells a lane that finished and waits for the owner from one whose claim is being checked, and lists it last", () => {
    const closesAt = Date.now() + 20 * 60_000;
    const waits = lane("ap-9-1", { status: "done-claimed", task: 9, closesAt });
    const shown = snapshot([waits, lane("ap-8-1", { status: "done-claimed", task: 8 }), lane("ap-7-1", { task: 7 })]);
    expect(agentLanes(shown, []).open.map(({ lane: { key }, standing }) => [key, standing])).toEqual([
      ["ap-8-1", "claimed"], ["ap-7-1", "working"], ["ap-9-1", "waiting"],
    ]);
    show({ snapshot: shown }, [], "ap-9-1");
    const view = screen.getByRole("region", { name: "Lane ap-9-1" });
    expect(within(view).getByText(en.app.machines.laneWaits)).toBeInTheDocument();
    expect(within(view).queryByText(en.app.machines.laneStatus["done-claimed"])).toBeNull();
  });

  it("shows no lane while the first status is awaited, saying why it has not come", () => {
    show({ snapshot: null, error: "no connection" }, [], "ap-7-1");
    expect(screen.getByRole("alert")).toHaveTextContent("no connection");
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).toBeNull();
    expect(screen.getByRole("button", { name: en.app.agents.title })).toBeInTheDocument();
  });

  describe("with the lane's workflow", () => {
    // React Flow loads with the first lane workflow shown; load it once here, outside any test's wait.
    beforeAll(() => import("@/components/lane-dag"));

    /** A workflow run of one step under way, as a lane's omo reports it. */
    const workflow: SupervisorLaneDag = {
      at: Date.now(),
      runs: [
        {
          runId: "dag_1",
          name: "Ship it",
          status: "running",
          createdAt: "2026-12-08T01:06:13.112Z",
          updatedAt: "2026-12-08T01:06:43.464Z",
          counts: { total: 1, running: 1 },
          nodes: [{ id: "build", state: "running", dependsOn: [], attempt: 1 }],
          waves: [["build"]],
        },
      ],
    };
    const dagTitle = en.details.lane.dag.title;

    it("draws an open lane's workflow in the lane's view beside its conversation on a wide window", async () => {
      show({ snapshot: snapshot([lane("ap-7-1", { task: 7, dag: workflow })]) }, [], "ap-7-1");
      const view = screen.getByRole("region", { name: "Lane ap-7-1" });
      expect(within(view).getByRole("radio", { name: en.details.lane.conversation.title })).toBeChecked();
      expect(within(view).queryByRole("radio", { name: dagTitle })).toBeNull();
      expect(await within(view).findByRole("heading", { name: dagTitle })).toBeVisible();
      expect(screen.queryByRole("tab", { name: dagTitle })).toBeNull();
    });

    it("draws a finished lane's workflow as the status reports it, else as the lane's task saved it for the lane", async () => {
      // Signed in, so that the files of a lane's task are read: task 9 holds the workflow its lane ap-9-1 last
      // reported, which the supervisor saved there as the lane closed.
      localStorage.setItem("toodo-server-token", "secret");
      const saved = { id: 5, name: "lane-dag-ap-9-1.json", contentType: "application/json", size: 1 };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (path: string, init?: RequestInit) => {
          if (path === "/api/rpc/list_task_attachments") {
            const { taskId } = JSON.parse(String(init?.body)) as { taskId: number };
            return Response.json(taskId === 9 ? [saved] : []);
          }
          if (path === "/api/chat/attachments/5") return Response.json(workflow);
          // The lanes' conversations, as lanes with no messages have them.
          if (/^\/api\/supervisor\/lanes\/[^/]+\/conversation/.test(path)) {
            return Response.json({ ok: true, conversation: { entries: [], more: false, state: null } });
          }
          return new Response("Toodo API: not found.\n", { status: 404 });
        }),
      );
      const closedAt = Date.now() - 60_000;
      const { showLane } = show(
        {
          snapshot: snapshot(
            [lane("ap-8-1", { status: "verified-done", task: 8, dag: workflow })],
            [archived("ap-9-1", closedAt, { task: 9 }), archived("ap-9-0", closedAt - 60_000, { task: 9 })],
          ),
        },
        [],
        "ap-8-1",
      );

      // A finished lane the status still reports with its workflow draws it beside its conversation, with no switch.
      const reported = screen.getByRole("region", { name: "Lane ap-8-1" });
      expect(within(reported).getByText(en.details.lane.closedNote)).toBeInTheDocument();
      expect(within(reported).queryByRole("radiogroup")).toBeNull();
      expect(await within(reported).findByRole("heading", { name: dagTitle })).toBeVisible();

      // An archived lane the status reports without it draws the one its task saved for it, beside its conversation.
      showLane("ap-9-1");
      expect(await within(screen.getByRole("region", { name: "Lane ap-9-1" })).findByRole("heading", { name: dagTitle })).toBeVisible();

      // Another lane of that task draws none: the task's newest saved workflow is not its own.
      showLane("ap-9-0");
      const other = screen.getByRole("region", { name: "Lane ap-9-0" });
      expect(within(other).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
      expect(within(other).queryByRole("heading", { name: dagTitle })).toBeNull();
    });
  });
});
