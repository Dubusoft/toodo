import { useEffect, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentStatus, agentLanes } from "@/components/agent-status";
import { useDoriConnected } from "@/components/dori-config-panel";
import type { ChatThread, Task, Workspace } from "@/lib/bindings";
import { useChatThreads, useTasks, useWorkspaces } from "@/lib/queries";
import type { SupervisorClosedLane, SupervisorLane, SupervisorStatusSnapshot } from "@/lib/supervisor-status";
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

const work = en.app.work;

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
const task = (id: number, title: string) => ({ id, workspaceId: 1, title }) as Task;

/**
 * Shows the Agents page with the status `state`, the chat `threads`, and the lane `laneKey` the address names;
 * `showLane` shows it again with another lane named, as the address changing does.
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
  const { rerender } = render(page(laneKey));
  return { ...handlers, showLane: (key: string | null) => rerender(page(key)) };
}

/** The list column: the page's heading and what is listed under it, apart from the lane shown beside it. */
function listColumn(): HTMLElement {
  // Found while a phone hides it behind the lane, too.
  return screen.getByRole("heading", { hidden: true, level: 2, name: "Agents" }).parentElement!;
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

beforeEach(() => {
  vi.mocked(useDoriConnected).mockReturnValue(true);
  vi.mocked(useWorkspaces).mockReturnValue({ data: [toodo] } as ReturnType<typeof useWorkspaces>);
  vi.mocked(useTasks).mockReturnValue({ data: [task(7, "Add the agents page"), task(8, "Fix login")] } as ReturnType<typeof useTasks>);
});

afterEach(() => {
  vi.unstubAllGlobals();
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

describe("AgentStatus: the lane beside the list", () => {
  const lanes = [
    lane("ap-7-1", { task: 7, screen: { text: "$ npm test" } }),
    lane("ap-8-1", { task: 8 }),
    lane("solo"),
    lane("ap-9-1", { status: "closed", task: 9 }),
  ];

  beforeEach(() => {
    vi.mocked(useTasks).mockReturnValue({
      data: [task(7, "Add the work page"), task(8, "Fix login"), task(9, "Old work")],
    } as ReturnType<typeof useTasks>);
  });

  const details = () => screen.getByRole("complementary", { name: en.details.sheet.title });
  const current = () =>
    Array.from(listColumn().querySelectorAll('[aria-current="true"]')).map((card) => card.closest("li")!.getAttribute("data-lane"));

  it("shows the first open lane live beside the list while none is named, with its task, watching the status", async () => {
    show({ snapshot: snapshot(lanes) });

    expect(current()).toEqual(["ap-7-1"]);
    expect(cardOf("ap-7-1")).toHaveClass("bg-primary/10");
    expect(cardOf("ap-8-1")).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("heading", { level: 3, name: "#7 Add the work page" })).toBeInTheDocument();
    expect(within(details()).getByText("Add the work page")).toBeInTheDocument();
    expect(await liveScreen("ap-7-1")).toBeInTheDocument();
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: true });
    // The list and the lane share the page: no back button, as on a phone.
    expect(listColumn()).toBeVisible();
    expect(screen.queryByRole("button", { name: en.app.agents.title })).toBeNull();
  });

  it("asks for the lane of the card clicked, and shows it in place of the other with no dialog", () => {
    const { onSelectLane, showLane } = show({ snapshot: snapshot(lanes) });

    fireEvent.click(cardOf("solo"));
    expect(onSelectLane).toHaveBeenCalledWith("solo");
    showLane("solo");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(current()).toEqual(["solo"]);
    expect(screen.getByRole("region", { name: "Lane solo" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).toBeNull();
    expect(within(details()).getByText(work.noTask)).toBeInTheDocument();
  });

  it("shows the named lane's task beside its terminal, following the lane the address names", () => {
    const { showLane } = show({ snapshot: snapshot(lanes) }, [], "ap-8-1");
    expect(current()).toEqual(["ap-8-1"]);
    expect(screen.getByRole("region", { name: "Lane ap-8-1" })).toBeInTheDocument();
    expect(within(details()).getByText("Fix login")).toBeInTheDocument();

    showLane("ap-7-1");
    expect(screen.getByRole("region", { name: "Lane ap-7-1" })).toBeInTheDocument();
    expect(within(details()).getByText("Add the work page")).toBeInTheDocument();
    expect(within(details()).queryByText("Fix login")).toBeNull();

    // A lane the list does not hold gives way to a listed one.
    showLane("gone");
    expect(current()).toEqual(["ap-7-1"]);
  });

  it("shows a finished lane read only, without its task's details or a live screen", () => {
    const closedAt = Date.now() - 60_000;
    const { showLane } = show({ snapshot: snapshot(lanes, [archived("ap-5-1", closedAt, { task: 9 })]) }, [], "ap-9-1");

    expect(current()).toEqual(["ap-9-1"]);
    const view = screen.getByRole("region", { name: "Lane ap-9-1" });
    expect(within(view).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
    expect(within(view).queryByRole("radio", { name: en.details.lane.terminalDebug })).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByRole("button", { name: work.hideDetails })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    // An archived lane, listed only among the recently closed ones, opens the same way.
    showLane("ap-5-1");
    expect(current()).toEqual(["ap-5-1"]);
    const archivedView = screen.getByRole("region", { name: "Lane ap-5-1" });
    expect(within(archivedView).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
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
    expect(current()).toEqual(["ap-8-1"]);
    const closed = screen.getByRole("region", { name: "Lane ap-8-1" });
    expect(within(closed).getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Live screen of ap-8-1" })).toBeNull();
  });

  it("keeps the lane it picked while the list re-sorts as lanes report", () => {
    const { showLane } = show({ snapshot: snapshot(lanes) });
    expect(current()).toEqual(["ap-7-1"]);

    // ap-8-1 now reports, which sorts it first among the working lanes.
    vi.mocked(useSupervisorStatus).mockReturnValue({
      snapshot: snapshot([lanes[0]!, { ...lanes[1]!, report: { kind: "progress", text: "", at: Date.now() } }, lanes[2]!]),
      error: null,
    });
    showLane(null);
    expect(within(listColumn()).getAllByRole("listitem")[0]).toHaveAttribute("data-lane", "ap-8-1");
    expect(current()).toEqual(["ap-7-1"]);
    expect(screen.getByRole("region", { name: "Lane ap-7-1" })).toBeInTheDocument();
  });

  it("folds the details away and brings them back, across lanes", () => {
    const { showLane } = show({ snapshot: snapshot(lanes) }, [], "ap-7-1");
    fireEvent.click(screen.getByRole("button", { name: work.hideDetails }));
    expect(screen.queryByRole("complementary", { name: en.details.sheet.title })).toBeNull();
    expect(screen.getByRole("region", { name: "Lane ap-7-1" })).toBeVisible();

    showLane("ap-8-1");
    expect(screen.queryByRole("complementary", { name: en.details.sheet.title })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: work.showDetails }));
    expect(details()).toBeVisible();
    expect(screen.queryByRole("button", { name: work.showDetails })).toBeNull();
  });

  it("below xl shows the terminal or the task in the lane's room, keeping the task mounted behind the terminal", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 79.99rem)",
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    show({ snapshot: snapshot(lanes) }, [], "ap-7-1");
    // The list still shows beside the lane.
    expect(listColumn()).toBeVisible();
    const terminalTab = screen.getByRole("tab", { name: en.details.lane.terminal });
    expect(terminalTab).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("complementary")).toBeNull();
    const taskPanel = document.getElementById(screen.getByRole("tab", { name: en.details.lane.taskTab }).getAttribute("aria-controls")!)!;
    const taskDetails = within(taskPanel).getByText("Add the work page");
    expect(taskDetails).not.toBeVisible();
    expect(await liveScreen("ap-7-1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: en.details.lane.taskTab }));
    expect(within(screen.getByRole("tabpanel", { name: en.details.lane.taskTab })).getByText("Add the work page")).toBe(taskDetails);
    expect(taskDetails).toBeVisible();
    // The terminal's watch closes while the task shows.
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).toBeNull();

    fireEvent.click(terminalTab);
    expect(await liveScreen("ap-7-1")).toBeInTheDocument();
    expect(taskDetails).not.toBeVisible();
  });

  it("shows no lane while the first status is awaited, saying why it has not come", () => {
    show({ snapshot: null, error: "no connection" }, [], "ap-7-1");
    expect(screen.getByRole("alert")).toHaveTextContent("no connection");
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("says beside the list when no lane is listed at all, and shows a finished one while no lane works", () => {
    const { showLane } = show({ snapshot: snapshot([]) });
    expect(screen.getByText(en.app.agents.noLane)).toBeInTheDocument();
    expect(screen.getByText(en.app.agents.noLaneHint)).toBeInTheDocument();

    vi.mocked(useSupervisorStatus).mockReturnValue({ snapshot: snapshot([lanes[3]!]), error: null });
    showLane(null);
    expect(screen.queryByText(en.app.agents.noLane)).toBeNull();
    expect(current()).toEqual(["ap-9-1"]);
    expect(screen.getByRole("region", { name: "Lane ap-9-1" })).toBeInTheDocument();
  });

  it("on a phone shows the list or the lane named, with a way back to the list, watching only while the lane shows", async () => {
    phoneWindow();
    const { onSelectLane, showLane } = show({ snapshot: snapshot(lanes) });
    expect(listColumn()).toBeVisible();
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).toBeNull();
    expect(current()).toEqual([]);
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: false });

    fireEvent.click(cardOf("ap-8-1"));
    expect(onSelectLane).toHaveBeenLastCalledWith("ap-8-1");
    showLane("ap-8-1");
    expect(listColumn()).not.toBeVisible();
    expect(screen.getByRole("region", { name: "Lane ap-8-1" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: true });
    // Below xl too, the lane's terminal and its task take turns.
    expect(screen.getByRole("tab", { name: en.details.lane.terminal })).toHaveAttribute("aria-selected", "true");
    expect(await liveScreen("ap-8-1")).toBeInTheDocument();

    const back = screen.getByRole("button", { name: en.app.agents.title });
    expect(back).toHaveClass("min-h-11");
    fireEvent.click(back);
    expect(onSelectLane).toHaveBeenLastCalledWith(null);
    showLane(null);
    expect(listColumn()).toBeVisible();
    expect(screen.queryByRole("region", { name: "Lane ap-8-1" })).toBeNull();
    expect(useSupervisorStatus).toHaveBeenLastCalledWith(true, { watch: false });
  });
});
