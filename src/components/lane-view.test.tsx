import { useEffect, useLayoutEffect, useState, type ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderBare, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { MentionInChat } from "@/components/chat/conversation";
import { LaneWatch } from "@/components/lane-watch";
import { LoneLane, showTaskThread, TaskWithLane } from "@/components/lane-view";
import {
  commands,
  type ChatAttachment,
  type ChatMessage,
  type ChatThread,
  type ChatView,
  type LaneTerminalCloseReason,
  type ManualLaneEndReply,
  type ManualLaneStartReply,
  type Task,
  type TaskId,
} from "@/lib/bindings";
import { belowLg } from "@/lib/narrow";
import type { LaneConversationEntry, LaneConversationReply, LaneSendReply } from "@/lib/lane-conversation";
import { useStartTask, useTaskAttachments } from "@/lib/queries";
import type {
  SupervisorLane,
  SupervisorLaneDag,
  SupervisorLaneStatus,
  SupervisorScreen,
  SupervisorStatusSnapshot,
} from "@/lib/supervisor-status";
import { en } from "@/locales/en";
import { FakeTerminal, FakeWebglAddon } from "@/test/fake-xterm";
import type { DoriConfigView } from "@/lib/dori-config";
import { fetchDoriConfig } from "@/web/dori-config";
import { useSupervisorStatus } from "@/web/supervisor-status";

// Dori's config is unreadable unless a test serves it, as on a server without it.
vi.mock("@/web/dori-config", () => ({
  fetchDoriConfig: vi.fn(() => Promise.reject(new Error("Not Found"))),
  saveDoriConfig: vi.fn(),
}));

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
vi.mock("@xterm/addon-webgl", async () => ({ WebglAddon: (await import("@/test/fake-xterm")).FakeWebglAddon }));

/** Renders `ui` with a query client of its own, which a task's lane view reads the task's Starts from. */
function render(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderBare(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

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

/**
 * The files attached to the task as the server lists them, and the content of each by id: none, unless a test saves a
 * closed lane's workflow there as the supervisor does (`saveWorkflow`).
 */
const taskFiles: { list: ChatAttachment[]; contents: Record<number, string> } = { list: [], contents: {} };

/** Saves `dag` on the task as file `id`, as the supervisor saves the workflow lane `laneKey` last reported as it closes. */
function saveWorkflow(id: number, laneKey: string, dag: SupervisorLaneDag) {
  const content = JSON.stringify(dag);
  taskFiles.list.push({ id, name: `lane-dag-${laneKey}.json`, contentType: "application/json", size: content.length });
  taskFiles.contents[id] = content;
}

/**
 * The tasks the server lists, in which a task's lane view finds the lanes its task names: none, unless a test
 * lists some.
 */
let listedTasks: Task[] = [];

/** Task 9, finished, as the server lists it with `refs`: only what a task's lane view reads of it. */
const finishedTask = (refs: string[]) =>
  ({ id: 9, title: "Finished task", status: "done", resolution: "completed", wait: null, refs, dependsOn: [] }) as unknown as Task;

/**
 * Answers a request for the tasks, from `listedTasks`, or for the task's files, or for the content of one of them, from
 * `taskFiles`, as a task's lane view reads the lanes its task names and its closed lanes' saved workflows; `undefined`
 * for any other request.
 */
function taskFilesReply(path: string): Response | undefined {
  if (path === "/api/rpc/list_tasks") return Response.json(listedTasks);
  if (path === "/api/rpc/list_task_attachments") return Response.json(taskFiles.list);
  const id = /^\/api\/chat\/attachments\/(\d+)$/.exec(path)?.[1];
  if (id === undefined) return undefined;
  const content = taskFiles.contents[Number(id)];
  return content === undefined ? new Response("Toodo API: not found.\n", { status: 404 }) : new Response(content);
}

/**
 * Answers a read of a lane's conversation as a lane with no messages yet does, for the lane view, which opens on its
 * conversation; `undefined` for any other request.
 */
function conversationReply(path: string): Response | undefined {
  if (!/^\/api\/supervisor\/lanes\/[^/]+\/conversation(\?|$)/.test(path)) return undefined;
  return Response.json({ ok: true, conversation: { entries: [], more: false, state: null } } satisfies LaneConversationReply);
}

/**
 * What the task's lane area reads besides its lane, as the server has it: the task's chat thread (none unless a test
 * gives one) and its messages; Dori is never set up; the tasks are `listedTasks`.
 */
const taskChat: { thread: ChatThread | null; messages: ChatMessage[] } = {
  thread: null,
  messages: [],
};

/**
 * Answers what the task's lane area asks the server for its thread from `taskChat`: Dori's config (refused as a server
 * without Dori), and the commands (a command it does not name answers nothing); `undefined` for any other request.
 */
function taskChatReply(path: string): Response | undefined {
  if (path === "/api/dori/config") {
    return new Response("Toodo API: not found.\n", { status: 404 });
  }
  if (!path.startsWith("/api/rpc/")) return undefined;
  switch (path.slice("/api/rpc/".length)) {
    case "list_chat_threads":
      return Response.json(taskChat.thread === null ? [] : [taskChat.thread]);
    case "list_chat":
      return Response.json({
        agent: { name: "Dori", avatarUrl: null },
        messages: taskChat.messages,
        hasEarlier: false,
        typingUntil: null,
        activity: null,
      } satisfies ChatView);
    default:
      return Response.json(null);
  }
}

/** Task `id`'s thread, open and waiting on nothing unless `overrides` say otherwise. */
function chatThread(id: number, overrides: Partial<ChatThread> = {}): ChatThread {
  return {
    id: 50 + id,
    channelId: 1,
    title: `#${id} Ship it`,
    taskId: id as TaskId,
    status: "open",
    createdAt: 1,
    closedAt: null,
    unread: 0,
    lastMessageAt: null,
    lastMessage: null,
    awaitingAt: null,
    awaitingQuestion: null,
    stickyNoteId: null,
    ...overrides,
  };
}

/** Task `id`, unfinished unless `overrides` say otherwise. */
function chatTask(id: number, overrides: Partial<Task> = {}): Task {
  return {
    id: id as TaskId,
    workspaceId: 1,
    taskType: "feat",
    title: "Ship it",
    description: "",
    status: "in_progress",
    dependsOn: [],
    issue: null,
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
    ...overrides,
  };
}

/** Dori's report `body` in task `id`'s thread. */
function report(id: number, body: string): ChatMessage {
  return {
    id: 1,
    channelId: 1,
    threadId: 50 + id,
    author: "agent",
    body,
    at: 1_700_000_000,
    deliveredAt: null,
    ackedAt: null,
    handledAt: null,
    handledReplyId: null,
    handledTaskId: null,
    overdue: false,
    actions: [],
    chosen: null,
    choices: [],
    changeable: false,
    actionsClosed: null,
    form: null,
    formOf: null,
    choiceOf: null,
    attachments: [],
  };
}

/** Opens the Terminal tab of the lane view shown, which opens on the lane's conversation, once the view shows. */
async function showTerminal() {
  fireEvent.click(await screen.findByRole("radio", { name: en.details.lane.terminalDebug }));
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

/** `snapshot()` with lane ap-7-1 listed `status`, its screen unread, as the supervisor reads only a working lane's. */
function listed(status: SupervisorLaneStatus): SupervisorStatusSnapshot {
  const shown = snapshot();
  return { ...shown, lanes: shown.lanes.map((lane) => (lane.key === "ap-7-1" ? { ...lane, status, screen: null } : lane)) };
}

/**
 * Serves the status stream with `snapshot(screen)` and the task's files (`taskFiles`), and refuses to let a lane be
 * watched live, as a server that cannot do so answers; returns the paths of the status requests and of the watches
 * asked for.
 */
function followStatusRecordingPaths(screen?: LaneScreen, at?: number): { paths: string[]; watches: string[] } {
  const paths: string[] = [];
  const watches: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      const answered = taskFilesReply(path) ?? taskChatReply(path) ?? conversationReply(path);
      if (answered !== undefined) return answered;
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

/**
 * Answers each read of the status with `reply`, such as one that never comes, and leaves every other request to the
 * fetch stubbed before.
 */
function answerStatus(reply: () => Promise<Response>) {
  const answered = vi.mocked(fetch);
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) =>
      path.startsWith("/api/supervisor/status") ? reply() : answered(path, init),
    ),
  );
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

/** Opens the task's work view, which starts closed on a wide window, once its Open work button shows. */
async function openWork() {
  fireEvent.click(await screen.findByRole("button", { name: "Open work" }));
}

/** Lays the window out below `lg`, where a working lane shows in a tab of the task's details. */
function narrowWindow() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === belowLg,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

/** Lays the window out as a phone's, below every breakpoint, where a lane's view shows one of its panels at a time. */
function phoneWindow() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.startsWith("(max-width:"),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

/**
 * Lays a lane's view out 1024px wide, as a wide window's Agents page does, where it sets its workflow and its
 * conversation side by side: jsdom lays nothing out, so every element reads that wide until the test ends.
 */
function wideView() {
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1024);
  onTestFinished(() => width.mockRestore());
}

afterEach(() => {
  liveWatch.on = false;
  listedTasks = [];
  taskFiles.list = [];
  taskFiles.contents = {};
  Object.assign(taskChat, { thread: null, messages: [] });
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
    expect(screen.queryByRole("button", { name: "Open work" })).toBeNull();
  });

  it("shows nothing beside a task whose lane is closed, when the task names no lane", async () => {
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
    await openWork();
    // Task 7's working lane shows once the snapshot is in, by when task 9's closed lane has been seen.
    await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    expect(screen.getAllByRole("complementary")).toHaveLength(1);
    expect(screen.queryByRole("complementary", { name: "Lane ap-9-1" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.getByText("task 9 details")).toBeVisible();
    expect(screen.getByText("task 7 details")).toBeVisible();
  });

  it("shows the working lane in a view of its own beside the task, watching the status until it is closed", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const { paths, watches } = followStatusRecordingPaths();
    listedTasks = [chatTask(7)];
    render(<Details task={7} />);
    // On a wide window the lane's view starts closed, the details alone, until Open work is pressed.
    const open = await screen.findByRole("button", { name: "Open work" });
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(open);
    const panel = await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    // The task's status and title head the view, right above the lane's work.
    const heading = await within(panel).findByRole("heading", { name: "#7 Ship it" });
    expect(within(heading.parentElement!).getByText("In progress")).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.getByText("task details")).toBeVisible();
    expect(panel.closest("ul")).toBeNull();
    // The mark the details dock beside (`lane-view-open` in `src/index.css`).
    expect(panel).toHaveAttribute("data-lane-panel", "view");
    const lane = within(panel).getByRole("region", { name: "Lane ap-7-1" });
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status"));
    expect(within(lane).getByText("Working")).toBeInTheDocument();
    expect(within(lane).queryByText("mac-mini")).toBeNull();
    expect(within(lane).getByText("writing the view")).toBeInTheDocument();
    // The lane's links sit in the facts its status badge opens.
    fireEvent.click(within(lane).getByRole("button", { name: /^Details/ }));
    const facts = within(await screen.findByRole("dialog", { name: en.details.sheet.laneTitle }));
    expect(facts.getByRole("link", { name: "Pull request" })).toHaveAttribute("href", "https://github.com/o/r/pull/9");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    // Its terminal shows in a tab beside the conversation the view opens on.
    await showTerminal();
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

    fireEvent.click(screen.getByRole("button", { name: "Open work" }));
    expect(await screen.findByRole("complementary", { name: "Lane ap-7-1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open work" })).toBeNull();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status"));
  });

  it("below lg opens on the Task tab and shows the working lane in a Work tab, watching only while it shows", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    narrowWindow();
    const { paths } = followStatusRecordingPaths();
    listedTasks = [chatTask(7)];
    render(<Details task={7} />);
    const laneTab = await screen.findByRole("tab", { name: "Work" });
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
    const lanePanel = within(screen.getByRole("tabpanel", { name: "Work" }));
    const lane = lanePanel.getByRole("region", { name: "Lane ap-7-1" });
    expect(await lanePanel.findByRole("heading", { name: "#7 Ship it" })).toBeInTheDocument();
    expect(within(lane).getByText("writing the view")).toBeInTheDocument();
    expect(await within(lane).findByLabelText("Recent screen of ap-7-1")).toHaveTextContent("$ npm test");
    // The task stays mounted behind the Work tab, so an edit in progress survives a look at the lane.
    expect(details).toBeInTheDocument();
    expect(details).not.toBeVisible();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status"));

    fireEvent.click(taskTab);
    expect(screen.getByText("task details")).toBe(details);
    expect(details).toBeVisible();
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).not.toBeInTheDocument();
    await vi.waitFor(() => expect(paths.at(-1)).toBe("/api/supervisor/status?watch=0"));
  });

  it("below lg shows a task whose lane is closed without tabs, when the task names no lane", async () => {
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

  it("keeps the lane's view beside its task while the lane is claimed done, and closes it once the lane closes", async () => {
    const server = serveStart();
    server.publish(snapshot());
    render(<Details task={7} />);
    await openWork();
    const panel = await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    const lane = within(panel).getByRole("region", { name: "Lane ap-7-1" });
    expect(within(lane).getByText(en.app.machines.laneStatus.working)).toBeInTheDocument();

    server.publish(listed("done-claimed"));
    expect(await within(lane).findByText(en.app.machines.laneStatus["done-claimed"])).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Lane ap-7-1" })).toBe(panel);
    expect(within(lane).getByText("writing the view")).toBeInTheDocument();

    server.publish(listed("closed"));
    await vi.waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
    expect(screen.getByText("task details")).toBeVisible();
  });

  it("watches the terminal of a lane claimed done live", async () => {
    liveWatch.on = true;
    serveStart().publish(listed("done-claimed"));
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("region", { name: "Lane ap-7-1" }));
    expect(lane.getByText(en.app.machines.laneStatus["done-claimed"])).toBeInTheDocument();
    await showTerminal();
    expect(await lane.findByText("Live")).toBeInTheDocument();
    expect(lane.getByRole("group", { name: "Live screen of ap-7-1" })).toBeInTheDocument();
  });
});

const STARTED = "wm-7-0a1b2c3d4e";
const LEASE = { id: "lease-1", ticket: "ticket-1", expiresAt: 1_800_000_000_000 };
const startedLane: SupervisorLane = {
  key: STARTED,
  status: "working",
  task: 7,
  machine: "local",
  model: null,
  ageMin: 0,
  progress: null,
  webManual: true,
  screen: { text: "omo idle" },
};

/**
 * Signs in and serves the status stream, which starts with no lane and sends each snapshot `publish` is given; answers
 * task 7's web Start once `answer` is called, serves the task's files (`taskFiles`), refuses a watch, answers a request
 * for control with `controls` in turn, then with a lease whose stream stays open, saying it attached on `readyControl`
 * and closing on `closeControl`, and answers End lane with `ends` in turn, then as a lane that ended. Returns the
 * control, action and end requests made.
 */
function serveStart({ ends = [], controls: replies = [] }: { ends?: Response[]; controls?: Response[] } = {}) {
  localStorage.setItem("toodo-server-token", "secret");
  const encoder = new TextEncoder();
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let latest: SupervisorStatusSnapshot = { ...snapshot(), lanes: [] };
  const send = (stream: ReadableStreamDefaultController<Uint8Array>) =>
    stream.enqueue(encoder.encode(`event: status\ndata: ${JSON.stringify(latest)}\n\n`));
  let answer!: (reply: Response) => void;
  const started = new Promise<Response>((resolve) => (answer = resolve));
  const controls: string[] = [];
  const actions: { path: string; body: unknown }[] = [];
  const endings: { path: string; body: unknown }[] = [];
  let control: ReadableStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const open = (start: (stream: ReadableStreamDefaultController<Uint8Array>) => void) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              start(stream);
              init.signal?.addEventListener("abort", () => {
                streams.delete(stream);
                stream.error(new DOMException("aborted", "AbortError"));
              });
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      const answered = taskFilesReply(path) ?? taskChatReply(path) ?? conversationReply(path);
      if (answered !== undefined) return answered;
      if (path.startsWith("/api/supervisor/status")) {
        return open((stream) => {
          streams.add(stream);
          send(stream);
        });
      }
      if (path === "/api/tasks/7/manual-start") return started;
      if (path.endsWith("/watch")) return new Response("Toodo API: not found.\n", { status: 404 });
      if (path.endsWith("/actions")) {
        actions.push({ path, body: JSON.parse(String(init.body)) });
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/end")) {
        endings.push({ path, body: JSON.parse(String(init.body)) });
        return ends.shift() ?? Response.json({ outcome: "ended" } satisfies ManualLaneEndReply);
      }
      controls.push(`${init.method ?? "GET"} ${path}`);
      return init.method === "POST"
        ? (replies.shift() ?? Response.json(LEASE))
        : open((stream) => {
            control = stream;
          });
    }),
  );
  return {
    answer,
    controls,
    actions,
    endings,
    publish(next: SupervisorStatusSnapshot) {
      latest = next;
      for (const stream of streams) send(stream);
    },
    /** Says the control taken last attached, as the server does once its terminal is. */
    readyControl() {
      control?.enqueue(encoder.encode(`event: ready\ndata: ${JSON.stringify({ type: "ready" })}\n\n`));
    },
    /** Closes the stream of the control taken last as the server does, saying `reason`. */
    closeControl(reason: LaneTerminalCloseReason) {
      control?.enqueue(encoder.encode(`event: closed\ndata: ${JSON.stringify({ type: "closed", reason })}\n\n`));
    },
  };
}

/** Task 7's details, which can be closed and opened again, with a row's Start of it beside them. */
function StartedDetails() {
  const start = useStartTask(7 as TaskId);
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => start.mutate({ resumeInPlace: false })}>
        Start
      </button>
      <button type="button" onClick={() => setOpen(!open)}>
        {open ? "Close details" : "Open details"}
      </button>
      {open && <Details task={7} />}
    </>
  );
}

/**
 * Says how the status lists the started lane, from a stream of its own: each snapshot reaches its stream before (or
 * with) the details' later-opened one, and both update in microtasks ahead of React's render, so once it says a status
 * the details have rendered that snapshot too.
 */
function StartedStatus() {
  const { snapshot } = useSupervisorStatus(true, { watch: false });
  return <p>listed {snapshot?.lanes.find((lane) => lane.key === STARTED)?.status ?? "none"}</p>;
}

describe("TaskWithLane of a manual Start", () => {
  // xterm.js loads with the first lane terminal shown; load it once here, outside any test's wait.
  beforeAll(() => Promise.all([import("@/components/lane-watch"), import("@/components/manual-terminal")]));

  it("shows the lane starting, then takes control of its terminal once as it works", async () => {
    const lane = serveStart();
    render(<StartedDetails />);
    expect(screen.queryByRole("complementary")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    const starting = await screen.findByRole("complementary", { name: "Lane details" });
    expect(within(starting).getByText("Starting a lane for this task...")).toBeInTheDocument();

    // Started: the lane is named, and still starting until the status lists it working.
    lane.answer(Response.json({ outcome: "started", task: {} as never, laneKey: STARTED } satisfies ManualLaneStartReply));
    const panel = await screen.findByRole("complementary", { name: `Lane ${STARTED}` });
    expect(within(panel).getByText("Starting a lane for this task...")).toBeInTheDocument();
    expect(lane.controls).toEqual([]);

    lane.publish({ ...snapshot(), lanes: [startedLane] });
    expect(await within(panel).findByRole("button", { name: "Stop typing here" })).toBeInTheDocument();
    // Taking control as it first shows, the view opens on the lane's terminal rather than its conversation.
    expect(within(panel).getByRole("radio", { name: en.details.lane.terminalDebug })).toBeChecked();
    await vi.waitFor(() => expect(lane.controls).toEqual([`POST /api/lanes/${STARTED}/terminal`, `GET /api/lanes/${STARTED}/terminal`]));
    expect(within(panel).queryByRole("button", { name: "Type here" })).toBeNull();

    // Released, or the view shown again, control is asked for only on a click.
    fireEvent.click(within(panel).getByRole("button", { name: "Stop typing here" }));
    expect(await within(panel).findByRole("button", { name: "Type here" })).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Close lane" }));
    fireEvent.click(screen.getByRole("button", { name: "Open work" }));
    const again = await screen.findByRole("complementary", { name: `Lane ${STARTED}` });
    // Shown again, the view opens on the lane's conversation.
    await showTerminal();
    expect(await within(again).findByRole("button", { name: "Type here" })).toBeInTheDocument();
    expect(lane.controls.filter((request) => request.startsWith("POST"))).toHaveLength(1);
  });

  it("keeps a Resume's lane starting while it is listed paused, then takes control once as it works", async () => {
    const lane = serveStart();
    render(
      <>
        <StartedStatus />
        <StartedDetails />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    lane.answer(Response.json({ outcome: "started", task: {} as never, laneKey: STARTED } satisfies ManualLaneStartReply));
    const panel = await screen.findByRole("complementary", { name: `Lane ${STARTED}` });

    // The resumed lane is still listed paused: it is starting yet.
    lane.publish({ ...snapshot(), lanes: [{ ...startedLane, status: "paused" }] });
    await screen.findByText("listed paused");
    expect(panel).toBeInTheDocument();
    expect(within(panel).getByText("Starting a lane for this task...")).toBeInTheDocument();
    expect(lane.controls).toEqual([]);

    lane.publish({ ...snapshot(), lanes: [startedLane] });
    expect(await within(panel).findByRole("button", { name: "Stop typing here" })).toBeInTheDocument();
    await vi.waitFor(() => expect(lane.controls).toEqual([`POST /api/lanes/${STARTED}/terminal`, `GET /api/lanes/${STARTED}/terminal`]));
    expect(within(panel).queryByText("Starting a lane for this task...")).toBeNull();
  });

  it("says a started lane that closed before it worked is no longer open", async () => {
    const lane = serveStart();
    render(<StartedDetails />);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    lane.answer(Response.json({ outcome: "started", task: {} as never, laneKey: STARTED } satisfies ManualLaneStartReply));
    const panel = await screen.findByRole("complementary", { name: `Lane ${STARTED}` });

    lane.publish({ ...snapshot(), lanes: [{ ...startedLane, status: "closed" }] });
    expect(await within(panel).findByText("This lane is no longer open.")).toBeInTheDocument();
    expect(within(panel).queryByText("Starting a lane for this task...")).toBeNull();
    expect(lane.controls).toEqual([]);
  });

  it("does not show a Start that failed before the details were opened again", async () => {
    const lane = serveStart();
    render(<StartedDetails />);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    lane.answer(Response.json({ outcome: "held", detail: "3 of 3 lanes busy" } satisfies ManualLaneStartReply));
    const failed = await screen.findByRole("complementary", { name: "Lane details" });
    expect(await within(failed).findByRole("alert")).toBeInTheDocument();

    // Another lane comes to work on the task: the view that started it still says why its Start failed.
    lane.publish(snapshot());
    const working = await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    expect(within(working).getByRole("alert")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close details" }));
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open details" }));
    await openWork();
    const reopened = await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    expect(within(reopened).queryByRole("alert")).toBeNull();
  });

  it("leaves the details alone when Start changes status without opening a lane", async () => {
    const lane = serveStart();
    const planned: Task = {
      id: 7,
      workspaceId: 1,
      taskType: "feat",
      title: "task",
      description: "",
      status: "planned",
      dependsOn: [],
      issue: null,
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
    const startTask = vi.spyOn(commands, "startTask").mockResolvedValue({
      status: "ok",
      data: { ...planned, status: "in_progress" },
    });
    render(<StartedDetails />);
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByText("Starting a lane for this task...")).toBeInTheDocument();

    lane.answer(Response.json({ code: "no-supervisor", message: "Toodo API: no lane can open." }, { status: 503 }));
    await vi.waitFor(() => expect(startTask).toHaveBeenCalledWith(7, null, null));
    await vi.waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
    expect(screen.queryByText("Starting a lane for this task...")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("below lg selects the Work tab as the Start is asked for, and says there why it failed", async () => {
    narrowWindow();
    const lane = serveStart();
    render(<StartedDetails />);
    expect(screen.queryByRole("tablist")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByRole("tab", { name: "Work" })).toHaveAttribute("aria-selected", "true");
    const tab = screen.getByRole("tabpanel", { name: "Work" });
    expect(within(tab).getByText("Starting a lane for this task...")).toBeInTheDocument();

    lane.answer(Response.json({ outcome: "held", detail: "3 of 3 lanes busy" } satisfies ManualLaneStartReply));
    expect(await within(tab).findByRole("alert")).toHaveTextContent(
      "The lane did not start: Could not start the agent: no machine is free right now (3 of 3 lanes busy). The task was not started; try again later.",
    );
    expect(within(tab).queryByText("Starting a lane for this task...")).toBeNull();
  });
});

/**
 * Serves the started web-manual lane working (`serveStart`, End lane answered with `ends`), shows it alone, and opens
 * its terminal.
 */
async function showStartedLane(ends?: Response[]) {
  const lane = serveStart({ ends });
  lane.publish({ ...snapshot(), lanes: [startedLane] });
  render(
    <ul>
      <LoneLane laneKey={STARTED} />
    </ul>,
  );
  await showTerminal();
  return lane;
}

/** Gives jsdom the modal dialogs it lacks: Astryx AlertDialog opens its <dialog> with showModal. */
function modalDialogs() {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
}

describe("LaneView end of a web-manual lane", () => {
  // xterm.js loads with the first lane terminal shown; load it once here, outside any test's wait.
  beforeAll(() => Promise.all([import("@/components/lane-watch"), import("@/components/manual-terminal")]));
  beforeAll(modalDialogs);

  const ended = en.details.lane.controlEnded.ended;

  it("ends the lane of its task only once confirmed, then says it ended and offers neither control nor End lane", async () => {
    const lane = await showStartedLane();
    fireEvent.click(await screen.findByRole("button", { name: "End lane" }));
    const confirm = screen.getByRole("alertdialog");
    expect(lane.endings).toEqual([]);

    fireEvent.click(within(confirm).getByRole("button", { name: "End lane" }));
    expect(await screen.findByText(ended)).toHaveAttribute("role", "status");
    expect(lane.endings).toEqual([{ path: `/api/lanes/${STARTED}/end`, body: { task: 7 } }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Type here" })).toBeNull();
    expect(screen.queryByRole("button", { name: "End lane" })).toBeNull();
    expect(lane.controls).toEqual([]);
  });

  it("says why an end was not confirmed, and ends the lane when tried again", async () => {
    const lane = await showStartedLane([Response.json({ outcome: "unconfirmed", detail: "runner unreachable" } satisfies ManualLaneEndReply)]);
    fireEvent.click(await screen.findByRole("button", { name: "End lane" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "End lane" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("runner unreachable");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Type here" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "End lane" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "End lane" }));
    expect(await screen.findByText(ended)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(lane.endings).toHaveLength(2);
  });

  it("says the lane ended when the server ends control so, offering control no more", async () => {
    const lane = await showStartedLane();
    fireEvent.click(await screen.findByRole("button", { name: "Type here" }));
    await vi.waitFor(() => expect(lane.controls).toEqual([`POST /api/lanes/${STARTED}/terminal`, `GET /api/lanes/${STARTED}/terminal`]));

    lane.closeControl("ended");
    expect(await screen.findByText(ended)).toHaveAttribute("role", "status");
    expect(screen.queryByRole("button", { name: "Type here" })).toBeNull();
    expect(screen.queryByRole("button", { name: "End lane" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers control and End lane again when only the connection to the terminal was lost", async () => {
    const lane = await showStartedLane();
    fireEvent.click(await screen.findByRole("button", { name: "Type here" }));
    await vi.waitFor(() => expect(lane.controls).toEqual([`POST /api/lanes/${STARTED}/terminal`, `GET /api/lanes/${STARTED}/terminal`]));

    lane.closeControl("lost");
    expect(await screen.findByRole("button", { name: "Type here" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "End lane" })).toBeInTheDocument();
    expect(screen.queryByText(ended)).toBeNull();
  });
});

/** `snapshot()` with lane ap-7-1 listed taken over, as while the owner types in it from some browser. */
function takenOver(): SupervisorStatusSnapshot {
  const shown = snapshot();
  return { ...shown, lanes: shown.lanes.map((lane) => (lane.key === "ap-7-1" ? { ...lane, takeover: true } : lane)) };
}

/**
 * Says whether the status lists lane ap-7-1 taken over, from a stream of its own opened before the lane's: once it says
 * so of a snapshot, the lane's view has rendered that snapshot too (see `StartedStatus`).
 */
function TakeoverStatus() {
  const { snapshot } = useSupervisorStatus(true, { watch: false });
  const lane = snapshot?.lanes.find((candidate) => candidate.key === "ap-7-1");
  return <p>{lane?.takeover === true ? "listed taken over" : "listed free"}</p>;
}

/**
 * Serves autopilot lane ap-7-1 working, watched live (`serveStart`, control answered with `controls`), shows it alone,
 * and opens its terminal.
 */
async function showAutopilotLane(controls?: Response[]) {
  liveWatch.on = true;
  const lane = serveStart({ controls });
  lane.publish(snapshot());
  render(
    <>
      <TakeoverStatus />
      <ul>
        <LoneLane laneKey="ap-7-1" />
      </ul>
    </>,
  );
  await showTerminal();
  return lane;
}

describe("LaneView takeover of an autopilot lane", () => {
  // xterm.js loads with the first lane terminal shown; load it once here, outside any test's wait.
  beforeAll(() => Promise.all([import("@/components/lane-watch"), import("@/components/manual-terminal")]));
  beforeAll(modalDialogs);

  const t = en.details.lane;

  /** Takes the shown lane over, confirming it, and waits for its control to be asked for. */
  async function takeOver(lane: ReturnType<typeof serveStart>) {
    fireEvent.click(await screen.findByRole("button", { name: t.takeOver }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: t.takeOver }));
    await vi.waitFor(() => expect(lane.controls).toEqual(["POST /api/lanes/ap-7-1/terminal", "GET /api/lanes/ap-7-1/terminal"]));
  }

  it("takes over only once confirmed, typing in its live screen's place, and releases control back to the watch", async () => {
    const lane = await showAutopilotLane();
    expect(await screen.findByRole("group", { name: "Live screen of ap-7-1" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: t.takeOver }));
    const asked = screen.getByRole("alertdialog");
    expect(asked).toHaveTextContent(t.takeOverQuestion);
    fireEvent.click(within(asked).getByRole("button", { name: en.common.cancel }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(lane.controls).toEqual([]);
    expect(screen.queryByRole("button", { name: t.takeControl })).toBeNull();
    expect(screen.queryByRole("button", { name: t.endLane })).toBeNull();

    await takeOver(lane);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("group", { name: "Terminal of ap-7-1" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Live screen of ap-7-1" })).toBeNull();
    lane.readyControl();
    expect(await screen.findByText(t.inControl)).toBeInTheDocument();
    expect(screen.getByText(t.takenOverNote)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.endLane })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: t.releaseTakeover }));
    expect(await screen.findByRole("group", { name: "Live screen of ap-7-1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.takeOver })).toBeInTheDocument();
    await vi.waitFor(() => expect(lane.actions.at(-1)).toEqual({ path: `/api/lanes/ap-7-1/terminal/${LEASE.id}/actions`, body: { type: "close" } }));
    expect(lane.controls).toHaveLength(2);
  });

  it("shows Owner in control in Take over's place while another browser holds the lane", async () => {
    const lane = await showAutopilotLane();
    await screen.findByRole("button", { name: t.takeOver });
    lane.publish(takenOver());
    expect(await screen.findByText(t.ownerInControl)).toBeInTheDocument();
    expect(screen.getByText(t.ownerInControlHint)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.takeOver })).toBeNull();

    lane.publish(snapshot());
    expect(await screen.findByRole("button", { name: t.takeOver })).toBeInTheDocument();
    expect(screen.queryByText(t.ownerInControl)).toBeNull();
  });

  it("takes its own takeover, still listed once it released control, for no other browser's", async () => {
    const lane = await showAutopilotLane();
    await takeOver(lane);
    lane.readyControl();
    await screen.findByText(t.inControl);
    lane.publish(takenOver());
    await screen.findByText("listed taken over");

    fireEvent.click(screen.getByRole("button", { name: t.releaseTakeover }));
    expect(await screen.findByRole("button", { name: t.takeOver })).toBeInTheDocument();
    expect(screen.queryByText(t.ownerInControl)).toBeNull();

    // Once the status lists the lane free, a takeover it lists again is another browser's.
    lane.publish(snapshot());
    await screen.findByText("listed free");
    lane.publish(takenOver());
    expect(await screen.findByText(t.ownerInControl)).toBeInTheDocument();
  });

  it("says why a takeover was refused, and offers it again", async () => {
    const detail = "Toodo API: the lane terminal refused (not-eligible): a review lane; try again once it shows a terminal";
    const lane = await showAutopilotLane([new Response(`${detail}\n`, { status: 404 })]);
    fireEvent.click(await screen.findByRole("button", { name: t.takeOver }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: t.takeOver }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t.controlRefused(detail));
    expect(screen.getByRole("button", { name: t.takeOver })).toBeInTheDocument();
    expect(screen.queryByText(t.ownerInControl)).toBeNull();
    expect(lane.controls).toEqual(["POST /api/lanes/ap-7-1/terminal"]);
  });

  it("shows Owner in control once a takeover refused for another browser's control finds the lane listed taken over", async () => {
    const detail = "Toodo API: someone controls this lane's terminal already; release control in that browser, then take control again.";
    const lane = await showAutopilotLane([new Response(`${detail}\n`, { status: 409 })]);
    fireEvent.click(await screen.findByRole("button", { name: t.takeOver }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: t.takeOver }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t.controlRefused(detail));

    lane.publish(takenOver());
    expect(await screen.findByText(t.ownerInControl)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.takeOver })).toBeNull();
  });
});

/** A server whose Dori writes to its owner in `language`. */
const doriConfig = (language: string): DoriConfigView => ({
  path: "/home/a/.dori/config.json",
  present: true,
  error: null,
  entries: [{ key: "ownerLanguage", kind: "string", describe: "", values: null, required: false, value: language, access: "edit", restart: false }],
});

describe("LaneView language", () => {
  it("follows the App language, though Dori's language is Korean", async () => {
    vi.mocked(fetchDoriConfig).mockResolvedValue(doriConfig("Korean"));
    serveStart().publish(snapshot());
    render(
      <ul>
        <LoneLane laneKey="ap-7-1" />
      </ul>,
    );
    await vi.waitFor(() =>
      expect(document.querySelector("[data-lane-status='working']")).toHaveTextContent(en.app.machines.laneStatus.working),
    );
  });
});

describe("LaneView screen", () => {
  it("shows a styled screen with the terminal's colors and styles on its background", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths({ text: "FAIL ok\n한글", styled: "\x1b[1;31mFAIL\x1b[0m \x1b[7mok\x1b[0m\n한글" });
    render(<Details task={7} />);
    await openWork();
    const shown = await screen.findByLabelText("Recent screen of ap-7-1");
    expect(shown).toHaveStyle({ backgroundColor: "#282c34" });
    expect(within(shown).getByText("FAIL")).toHaveStyle({ color: "#f08080", fontWeight: "700" });
    expect(within(shown).getByText("ok")).toHaveStyle({ color: "#282c34", backgroundColor: "#ffffff" });
    expect([within(shown).getByText("한").style.display, within(shown).getByText("한").style.width]).toEqual(["inline-block", "2ch"]);
    expect(shown).not.toHaveTextContent("\x1b");
  });
});

describe("LaneView conversation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const t = en.details.lane;
  const brief = { kind: "user", id: "u1", text: "Add the Conversation tab." } as const;
  const message = t.conversation.message("ap-7-1");

  /** `snapshot()` with lane ap-7-1 listed waiting on a question prompt, as its screen read showed one. */
  function asking(): SupervisorStatusSnapshot {
    const shown = snapshot();
    return { ...shown, lanes: shown.lanes.map((lane) => (lane.key === "ap-7-1" ? { ...lane, asking: true } : lane)) };
  }

  /**
   * Serves the status stream with `shown`, the brief in lane ap-7-1's conversation, and the task's files (`taskFiles`);
   * refuses to let a lane be watched live, and refuses the owner's messages to lane ap-7-1 for a question prompt.
   * Returns the conversation reads and the bodies sent.
   */
  function serveLane(shown: SupervisorStatusSnapshot = snapshot()) {
    localStorage.setItem("toodo-server-token", "secret");
    const reads: string[] = [];
    const sends: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if (path === "/api/supervisor/lanes/ap-7-1/conversation?after=0") {
          reads.push(path);
          const read = { ok: true, conversation: { entries: [brief], more: false, state: "running" } } satisfies LaneConversationReply;
          return Response.json(read);
        }
        if (path === "/api/supervisor/lanes/ap-7-1/messages") {
          sends.push(JSON.parse(String(init.body)));
          const refused = { ok: false, code: "asking", error: "RUNNER_LANE_ASKING: a question prompt shows" } satisfies LaneSendReply;
          return Response.json(refused, { status: 409 });
        }
        return (
          taskFilesReply(path) ??
          taskChatReply(path) ??
          (path.startsWith("/api/lanes/") ? new Response("Toodo API: not found.\n", { status: 404 }) : streamOf(shown))
        );
      }),
    );
    return { reads, sends };
  }

  it("opens on the lane's conversation, reading it only while it shows, with the terminal mounted behind it", async () => {
    // Only the poll's interval is fake, so that the conversation is read only as it shows.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { reads } = serveLane();
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    const views = within(await lane.findByRole("radiogroup", { name: t.conversationOrTerminal }));
    const [conversation, terminal] = views.getAllByRole("radio");
    expect(conversation).toHaveAccessibleName(t.conversation.title);
    expect(terminal).toHaveAccessibleName(t.terminalDebug);
    expect(conversation).toBeChecked();
    expect(await lane.findByText(brief.text)).toBeVisible();
    expect(lane.getByRole("combobox", { name: message })).toBeVisible();
    expect(reads).toEqual(["/api/supervisor/lanes/ap-7-1/conversation?after=0"]);
    const recent = lane.getByLabelText("Recent screen of ap-7-1");
    expect(recent).not.toBeVisible();

    fireEvent.click(terminal);
    expect(recent).toBeVisible();
    expect(lane.queryByRole("region", { name: "Conversation of ap-7-1" })).toBeNull();

    fireEvent.click(conversation);
    expect(await lane.findByText(brief.text)).toBeVisible();
    expect(lane.getByLabelText("Recent screen of ap-7-1")).toBe(recent);
    expect(recent).not.toBeVisible();
    await vi.waitFor(() => expect(reads).toHaveLength(2));
  });

  it("opens the terminal from the conversation's hint while the lane waits on a question prompt", async () => {
    serveLane(asking());
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText(t.conversation.askingHint)).toBeVisible();
    expect(lane.queryByRole("combobox", { name: message })).toBeNull();

    fireEvent.click(lane.getByRole("button", { name: t.conversation.openTerminal }));
    expect(lane.getByRole("radio", { name: t.terminalDebug })).toBeChecked();
    expect(lane.getByLabelText("Recent screen of ap-7-1")).toBeVisible();
  });

  it("shows the question prompt the status lists as a card to answer in the conversation", async () => {
    const shown = asking();
    const question = { key: "q1", header: "Region", text: "Which region?", options: ["seoul", "tokyo"], ownAnswer: false, pending: 1 };
    serveLane({ ...shown, lanes: shown.lanes.map((lane) => (lane.key === "ap-7-1" ? { ...lane, question } : lane)) });
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    const card = within(await lane.findByRole("region", { name: t.conversation.questionLabel }));
    expect(card.getByText("Region")).toBeVisible();
    expect(card.getByText("Which region?")).toBeVisible();
    expect(card.getAllByRole("button", { name: /^(seoul|tokyo)$/ }).map((button) => button.textContent)).toEqual(["seoul", "tokyo"]);
    expect(lane.queryByText(t.conversation.askingHint)).toBeNull();
    expect(lane.queryByRole("combobox", { name: message })).toBeNull();
  });

  it("keeps what was typed while the owner answers in the terminal the question prompt a send was refused for", async () => {
    const { sends } = serveLane();
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    const input = await lane.findByRole("combobox", { name: message });
    fireEvent.input(input, { target: { textContent: "Ship it" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(await lane.findByRole("button", { name: t.conversation.openTerminal }));
    expect(sends).toEqual([{ text: "Ship it" }]);
    expect(lane.getByLabelText("Recent screen of ap-7-1")).toBeVisible();

    fireEvent.click(lane.getByRole("radio", { name: t.conversation.title }));
    expect(await lane.findByRole("combobox", { name: message })).toHaveTextContent("Ship it");
  });

  it("shows the lane's conversation before the first status arrives, with no terminal or switch to it", async () => {
    serveLane();
    answerStatus(() => new Promise<Response>(() => {}));
    showTaskThread(7 as TaskId, null, "ap-7-1");
    render(<Details task={7} />);
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText(brief.text)).toBeVisible();
    expect(lane.getByRole("combobox", { name: message })).toBeVisible();
    expect(lane.queryByRole("radiogroup", { name: t.conversationOrTerminal })).toBeNull();
    expect(lane.queryByLabelText("Recent screen of ap-7-1")).toBeNull();
  });
});

/** `snapshot()` with lane ap-7-1's workflow runs and subagents as its omo reported them, `dag`. */
function reporting(dag: SupervisorLaneDag): SupervisorStatusSnapshot {
  const shown = snapshot();
  return { ...shown, lanes: shown.lanes.map((lane) => (lane.key === "ap-7-1" ? { ...lane, dag } : lane)) };
}

/** Serves the status stream with `shown` and the task's files (`taskFiles`), and refuses to let a lane be watched live. */
function serveStatus(shown: SupervisorStatusSnapshot) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (path: string) =>
        taskFilesReply(path) ??
        taskChatReply(path) ??
        conversationReply(path) ??
        (path.startsWith("/api/lanes/") ? new Response("Toodo API: not found.\n", { status: 404 }) : streamOf(shown)),
    ),
  );
}

describe("LaneView workflow and subagents", () => {
  // React Flow loads with the first lane workflow or subagents shown; load it once here, outside any test's wait.
  beforeAll(() => import("@/components/lane-dag"));

  it("draws a working lane's subagents in its graph, headed Subagents, when its omo has run no workflow", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const dag: SupervisorLaneDag = {
      at: Date.now(),
      runs: [],
      tasks: [{ id: "st_1", label: "Survey the code", state: "running", agent: "explore", output: "Reading lane-view.tsx" }],
    };
    serveStatus(reporting(dag));
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));

    expect(await lane.findByRole("heading", { name: "Subagents" })).toBeInTheDocument();
    expect(lane.queryByRole("button", { name: "Subagents" })).toBeNull();
    expect(lane.getByText("Survey the code").closest(".react-flow__node-subagent")).not.toBeNull();
    expect(within(lane.getByRole("list", { name: "Subagents of this lane" })).getByRole("listitem")).toHaveTextContent(
      "Survey the code: Running, explore, Reading lane-view.tsx",
    );
    expect(lane.getByRole("button", { name: "Maximize subagents" })).toHaveAttribute("aria-pressed", "false");
    expect(lane.queryByRole("heading", { name: "Workflow" })).toBeNull();
  });

  it("keeps a done-claimed lane's workflow graph", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const dag: SupervisorLaneDag = {
      at: Date.now(),
      runs: [
        {
          runId: "dag_1",
          name: "Ship it",
          status: "completed",
          createdAt: "2026-12-08T01:06:13.112Z",
          updatedAt: "2026-12-08T01:06:43.464Z",
          completedAt: "2026-12-08T01:06:43.464Z",
          counts: { total: 1, completed: 1 },
          nodes: [{ id: "build", state: "completed", dependsOn: [], attempt: 1 }],
          waves: [["build"]],
        },
      ],
    };
    const shown = reporting(dag);
    const claimed: SupervisorStatusSnapshot = {
      ...shown,
      lanes: shown.lanes.map((lane) => (lane.key === "ap-7-1" ? { ...lane, status: "done-claimed", screen: null } : lane)),
    };
    serveStatus(claimed);
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));

    expect(await lane.findByRole("heading", { name: "Workflow" })).toBeInTheDocument();
  });

  it("maximizes the workflow in the terminal's place, keeping the terminal mounted behind it, and restores both", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    serveStatus(reporting(lastWorkflow));
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    await showTerminal();
    const maximize = await lane.findByRole("button", { name: "Maximize workflow" });
    const terminal = lane.getByLabelText("Recent screen of ap-7-1");
    // The graph's panel, the first child of the body that follows the Workflow heading's line: sized by its width below
    // the terminal, or by CSS to fill the room it is given.
    const graph = lane.getByRole("heading", { name: "Workflow" }).parentElement!.parentElement!.nextElementSibling!
      .firstElementChild as HTMLElement;
    expect(terminal.compareDocumentPosition(graph) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(maximize).toHaveAttribute("aria-pressed", "false");
    expect(lane.getByRole("button", { name: "Maximize terminal" })).toHaveAttribute("aria-pressed", "false");
    expect(graph.style.height).not.toBe("");

    fireEvent.click(maximize);
    expect(maximize).toHaveAttribute("aria-pressed", "true");
    expect(terminal).toBeInTheDocument();
    expect(terminal).not.toBeVisible();
    expect(lane.queryByRole("button", { name: "Maximize terminal" })).toBeNull();
    expect(graph.style.height).toBe("");
    expect(localStorage.getItem("toodo-lane-maximized")).toBe("workflow");

    fireEvent.click(maximize);
    expect(maximize).toHaveAttribute("aria-pressed", "false");
    expect(terminal).toBeVisible();
    expect(graph.style.height).not.toBe("");
    expect(localStorage.getItem("toodo-lane-maximized")).toBeNull();
  });

  it("opens with the panel this browser maximized last, and toggles a panel on a double-click on its heading", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    localStorage.setItem("toodo-lane-maximized", "workflow");
    serveStatus(reporting(lastWorkflow));
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    const maximize = await lane.findByRole("button", { name: "Maximize workflow" });
    const terminal = lane.getByLabelText("Recent screen of ap-7-1");
    expect(maximize).toHaveAttribute("aria-pressed", "true");
    expect(terminal).not.toBeVisible();

    // A double-click on a button in the heading's line is left to the button.
    fireEvent.doubleClick(maximize);
    expect(maximize).toHaveAttribute("aria-pressed", "true");

    fireEvent.doubleClick(lane.getByText(/^Reported /));
    expect(maximize).toHaveAttribute("aria-pressed", "false");
    await showTerminal();
    expect(terminal).toBeVisible();
    expect(localStorage.getItem("toodo-lane-maximized")).toBeNull();

    fireEvent.doubleClick(lane.getByText("ap-7-1", { selector: "h5" }));
    expect(lane.getByRole("button", { name: "Maximize terminal" })).toHaveAttribute("aria-pressed", "true");
    expect(terminal).toBeVisible();
    expect(lane.queryByRole("heading", { name: "Workflow" })).toBeNull();
    expect(localStorage.getItem("toodo-lane-maximized")).toBe("terminal");
  });

  it("on a phone shows the conversation or, once chosen, the workflow, one at a time and with nothing to maximize", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    phoneWindow();
    serveStatus(reporting(lastWorkflow));
    render(<Details task={7} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Work" }));
    const lane = within(screen.getByRole("region", { name: "Lane ap-7-1" }));
    const workflow = await lane.findByRole("radio", { name: "Workflow" });
    const terminal = lane.getByLabelText("Recent screen of ap-7-1");
    expect(within(lane.getByRole("radiogroup", { name: "Panel to show" })).getByRole("radio", { name: "Conversation" })).toBeChecked();
    await showTerminal();
    expect(terminal).toBeVisible();
    expect(lane.queryByRole("heading", { name: "Workflow" })).toBeNull();
    expect(lane.queryByRole("button", { name: /^Maximize/ })).toBeNull();

    fireEvent.click(workflow);
    expect(workflow).toBeChecked();
    expect(await lane.findByRole("heading", { name: "Workflow" })).toBeVisible();
    expect(terminal).toBeInTheDocument();
    expect(terminal).not.toBeVisible();
    expect(lane.queryByRole("button", { name: /^Maximize/ })).toBeNull();
    expect(localStorage.getItem("toodo-lane-narrow-panel")).toBe("workflow");
  });

  it("on a phone offers an open lane's workflow, conversation and terminal in one switch", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    phoneWindow();
    serveStatus(reporting(lastWorkflow));
    render(<Details task={7} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Work" }));
    const lane = within(screen.getByRole("region", { name: "Lane ap-7-1" }));
    const panels = await lane.findByRole("radiogroup", { name: en.details.lane.panelShown });
    expect(lane.getAllByRole("radiogroup")).toHaveLength(1);
    expect(lane.queryByRole("radiogroup", { name: en.details.lane.conversationOrTerminal })).toBeNull();
    const radios = within(panels).getAllByRole("radio");
    expect(radios).toHaveLength(3);
    const [workflow, conversation, terminal] = radios;
    expect(workflow).toHaveAccessibleName(en.details.lane.dag.title);
    expect(conversation).toHaveAccessibleName(en.details.lane.conversation.title);
    expect(terminal).toHaveAccessibleName(en.details.lane.terminalDebug);
    expect(conversation).toBeChecked();
    expect(await lane.findByRole("region", { name: "Conversation of ap-7-1" })).toBeVisible();
    const recent = lane.getByLabelText("Recent screen of ap-7-1");
    expect(recent).not.toBeVisible();

    fireEvent.click(terminal);
    expect(terminal).toBeChecked();
    expect(conversation).not.toBeChecked();
    expect(recent).toBeVisible();
    expect(lane.queryByRole("region", { name: "Conversation of ap-7-1" })).toBeNull();
    // The conversation and the terminal share the terminal's panel, shown by default, which this browser does not keep.
    expect(localStorage.getItem("toodo-lane-narrow-panel")).toBeNull();

    // Back on the conversation, the terminal stays mounted behind it.
    fireEvent.click(conversation);
    expect(await lane.findByRole("region", { name: "Conversation of ap-7-1" })).toBeVisible();
    expect(lane.getByLabelText("Recent screen of ap-7-1")).toBe(recent);
    expect(recent).not.toBeVisible();
  });

  it("on a phone opens a lane's facts from a status badge in the row of its conversation or terminal switch", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    phoneWindow();
    serveStatus(snapshot());
    render(<Details task={7} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Work" }));
    const lane = within(screen.getByRole("region", { name: "Lane ap-7-1" }));
    const summary = await lane.findByRole("button", { name: /^Details/ });
    expect(summary).toHaveTextContent("writing the view");
    expect(
      lane.getByRole("radiogroup", { name: en.details.lane.conversationOrTerminal }).parentElement,
    ).toContainElement(summary);
    expect(lane.queryByRole("heading", { name: en.details.sheet.laneTitle })).toBeNull();
    expect(lane.queryByText(en.details.lane.opened)).toBeNull();

    fireEvent.click(summary);
    const facts = within(await screen.findByRole("dialog", { name: en.details.sheet.laneTitle }));
    expect(facts.getByText(en.details.lane.opened)).toBeVisible();
    expect(facts.getByText("ap-7-1", { selector: "dd" })).toBeVisible();
  });

  it("in a wide view opens a lane's facts from its status badge instead of showing them in a block", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    wideView();
    serveStatus(snapshot());
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    const summary = await lane.findByRole("button", { name: /^Details/ });
    expect(lane.queryByRole("heading", { name: en.details.sheet.laneTitle })).toBeNull();
    expect(lane.queryByText(en.details.lane.opened)).toBeNull();

    fireEvent.click(summary);
    const facts = within(await screen.findByRole("dialog", { name: en.details.sheet.laneTitle }));
    expect(facts.getByText(en.details.lane.opened)).toBeVisible();
    expect(facts.getByText("ap-7-1", { selector: "dd" })).toBeVisible();
    expect(facts.getByText(en.details.lane.model)).toBeVisible();
  });

  it("in a wide view sets the conversation left of the workflow at the room's full height, and maximizes either", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    wideView();
    serveStatus(reporting(lastWorkflow));
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    const heading = await lane.findByRole("heading", { name: "Workflow" });
    // The graph's panel, the first child of the body that follows the Workflow heading's line; the view's panel that
    // holds the workflow's window; and the row that holds both panels.
    const graph = heading.parentElement!.parentElement!.nextElementSibling!.firstElementChild as HTMLElement;
    const workflow = heading.parentElement!.parentElement!.parentElement!.parentElement!;
    const row = workflow.parentElement!;
    const conversation = await lane.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(row).toHaveClass("flex", "min-h-0", "flex-1", "gap-4");
    expect(workflow).toHaveClass("w-1/3", "shrink-0");
    expect(row).toContainElement(conversation);
    expect(workflow.compareDocumentPosition(conversation) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    // The switch sits above the row, so that both panels' boxes begin at the row's top.
    const views = lane.getByRole("radiogroup", { name: en.details.lane.conversationOrTerminal });
    expect(row).not.toContainElement(views);
    expect(views.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lane.queryByRole("radiogroup", { name: "Panel to show" })).toBeNull();
    // Filling the workflow's height rather than sized by its width.
    expect(graph.style.height).toBe("");

    const maximize = lane.getByRole("button", { name: "Maximize workflow" });
    fireEvent.click(maximize);
    expect(workflow).toHaveClass("flex-1");
    expect(workflow).not.toHaveClass("w-1/3");
    expect(conversation).not.toBeVisible();

    fireEvent.click(maximize);
    expect(workflow).toHaveClass("w-1/3");
    expect(conversation).toBeVisible();

    await showTerminal();
    const terminal = lane.getByLabelText("Recent screen of ap-7-1");
    expect(workflow.compareDocumentPosition(terminal) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    fireEvent.click(lane.getByRole("button", { name: "Maximize terminal" }));
    expect(lane.queryByRole("heading", { name: "Workflow" })).toBeNull();
    expect(row).toContainElement(terminal);
    expect(terminal).toBeVisible();
  });

  it("on a phone keeps one panel at a time under its switch, however wide its view measures", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    phoneWindow();
    wideView();
    serveStatus(reporting(lastWorkflow));
    render(<Details task={7} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Work" }));
    const lane = within(screen.getByRole("region", { name: "Lane ap-7-1" }));
    const panels = within(await lane.findByRole("radiogroup", { name: "Panel to show" }));
    const conversation = await lane.findByRole("region", { name: "Conversation of ap-7-1" });
    expect(panels.getByRole("radio", { name: "Conversation" })).toBeChecked();
    expect(conversation).toBeVisible();
    expect(lane.queryByRole("heading", { name: "Workflow" })).toBeNull();

    fireEvent.click(panels.getByRole("radio", { name: "Workflow" }));
    const heading = await lane.findByRole("heading", { name: "Workflow" });
    // The view's panel that holds the workflow's window, alone in the view rather than in a row beside the other.
    const workflow = heading.parentElement!.parentElement!.parentElement!.parentElement!;
    expect(workflow).toHaveClass("flex-1");
    expect(workflow.parentElement).toHaveClass("contents");
    expect(conversation).not.toBeVisible();
  });
});

/** The workflow a closed lane last reported, as the supervisor saves it on the lane's task: a run done and a subagent. */
const lastWorkflow: SupervisorLaneDag = {
  at: Date.now() - 60 * 60_000,
  runs: [
    {
      runId: "dag_1",
      name: "Ship it",
      status: "completed",
      createdAt: "2026-12-08T01:06:13.112Z",
      updatedAt: "2026-12-08T01:06:43.464Z",
      completedAt: "2026-12-08T01:06:43.464Z",
      counts: { total: 1, completed: 1 },
      nodes: [{ id: "build", state: "completed", dependsOn: [], attempt: 1 }],
      waves: [["build"]],
    },
  ],
  tasks: [{ id: "st_1", label: "Survey the code", state: "completed", agent: "explore", output: "Read lane-view.tsx" }],
};

/** Says how many files task `task` has once the server listed them, from the list its lane view reads as well. */
function FilesListed({ task }: { task: number }) {
  const files = useTaskAttachments(task as TaskId);
  return files.data === undefined ? null : <p>{files.data.length} files listed</p>;
}

describe("TaskWithLane of a closed lane", () => {
  // React Flow loads with the first lane workflow or subagents shown; load it once here, outside any test's wait.
  beforeAll(() => import("@/components/lane-dag"));

  /** Lane ap-9-1's conversation as the lane left it: its brief and its agent's last words. */
  const leftConversation: LaneConversationEntry[] = [
    { kind: "user", id: "u1", text: "Add the Conversation tab." },
    { kind: "assistant", id: "a1", text: "The tab is in." },
  ];

  /**
   * Serves the status stream with `snapshot()`, where task 9's lane ap-9-1 is closed, the tasks and the task's files
   * (`listedTasks`, `taskFiles`), and lane ap-9-1's conversation as the lane left it (`leftConversation`); refuses to
   * let a lane be watched live. Returns the conversation reads.
   */
  function serveLeftConversation(): string[] {
    localStorage.setItem("toodo-server-token", "secret");
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path.startsWith("/api/supervisor/lanes/ap-9-1/conversation")) {
          reads.push(path);
          const read = { ok: true, conversation: { entries: leftConversation, more: false, state: "idle" } } satisfies LaneConversationReply;
          return Response.json(read);
        }
        return (
          taskFilesReply(path) ??
          (path.startsWith("/api/lanes/") ? new Response("Toodo API: not found.\n", { status: 404 }) : streamOf(snapshot()))
        );
      }),
    );
    return reads;
  }

  it("offers the workflow the task's closed lane saved, read only, showing it only once asked", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const { paths, watches } = followStatusRecordingPaths();
    // The task's lane ran before, saving a workflow then too: the newest saved shows.
    saveWorkflow(3, "ap-9-0", {
      at: Date.now() - 2 * 60 * 60_000,
      runs: [],
      tasks: [{ id: "st_0", label: "Earlier survey", state: "completed" }],
    });
    saveWorkflow(5, "ap-9-1", lastWorkflow);
    render(<Details task={9} />);

    // From lg up its view starts closed, so that a finished task does not cover the window.
    const show = await screen.findByRole("button", { name: "Open work" });
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getByText("task details")).toBeVisible();

    fireEvent.click(show);
    const panel = await screen.findByRole("complementary", { name: "Lane ap-9-1" });
    const lane = within(within(panel).getByRole("region", { name: "Lane ap-9-1" }));
    expect(lane.getByText(en.details.lane.closedNote)).toBeInTheDocument();
    expect(await lane.findByRole("heading", { name: "Workflow" })).toBeInTheDocument();
    expect(within(lane.getByRole("list", { name: "Subagents of this lane" })).getByRole("listitem")).toHaveTextContent(
      "Survey the code: Completed, explore, Read lane-view.tsx",
    );
    expect(lane.queryByText(/Earlier survey/)).toBeNull();
    // Read only: no terminal is watched, nor the status for the screens a closed lane has none of.
    expect(watches).toEqual([]);
    expect(paths).toEqual(["/api/supervisor/status?watch=0"]);

    fireEvent.click(within(panel).getByRole("button", { name: "Close lane" }));
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.getByRole("button", { name: "Open work" })).toBeInTheDocument();
  });

  it("below lg offers the saved workflow in a Work tab, opening on the Task tab", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    narrowWindow();
    followStatusRecordingPaths();
    saveWorkflow(5, "ap-9-1", lastWorkflow);
    render(<Details task={9} />);
    const laneTab = await screen.findByRole("tab", { name: "Work" });
    expect(screen.getByRole("tab", { name: "Task" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("task details")).toBeVisible();

    fireEvent.click(laneTab);
    const lane = within(within(screen.getByRole("tabpanel", { name: "Work" })).getByRole("region", { name: "Lane ap-9-1" }));
    expect(lane.getByText(en.details.lane.closedNote)).toBeInTheDocument();
    // Its run and its subagent are drawn in one graph, under the workflow's heading alone.
    expect(await lane.findByRole("heading", { name: "Workflow" })).toBeInTheDocument();
    expect(lane.getByRole("list", { name: "Subagents of this lane" })).toBeInTheDocument();
    expect(lane.queryByRole("heading", { name: "Subagents" })).toBeNull();
  });

  it("gives an open lane of the task the saved workflow's place, and offers that again once the lane closes", async () => {
    const server = serveStart();
    saveWorkflow(4, "ap-7-0", lastWorkflow);
    render(<Details task={7} />);
    expect(await screen.findByRole("button", { name: "Open work" })).toBeInTheDocument();

    // A lane opens for the task: its view shows once opened, in the saved workflow's place.
    server.publish(snapshot());
    await vi.waitFor(() => expect(screen.getByText("task details")).toBeVisible());
    await openWork();
    const panel = await screen.findByRole("complementary", { name: "Lane ap-7-1" });
    expect(within(panel).getByText("writing the view")).toBeInTheDocument();
    expect(within(panel).queryByText(en.details.lane.closedNote)).toBeNull();
    expect(screen.queryByRole("button", { name: "Open work" })).toBeNull();

    // Once it closes, the view stays open on the saved workflow again, until closed.
    server.publish(listed("closed"));
    const closed = within(await screen.findByRole("complementary", { name: "Lane ap-7-0" }));
    expect(await closed.findByText(en.details.lane.closedNote)).toBeInTheDocument();
    fireEvent.click(closed.getByRole("button", { name: "Close lane" }));
    expect(await screen.findByRole("button", { name: "Open work" })).toBeInTheDocument();
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("shows nothing beside a task none of whose files is a saved workflow", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    taskFiles.list = [
      { id: 2, name: "report.md", contentType: "text/markdown", size: 2048 },
      { id: 3, name: "lane-dag-ap-9-1.md", contentType: "text/markdown", size: 64 },
    ];
    render(
      <>
        <FilesListed task={9} />
        <Details task={9} />
      </>,
    );
    // Its lane view reads the same list, so once the files are listed it has read them too.
    await screen.findByText("2 files listed");
    expect(screen.queryByRole("button", { name: "Open work" })).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("in a wide view sets the closed lane's conversation left of its saved workflow, read once and read only", async () => {
    wideView();
    const reads = serveLeftConversation();
    saveWorkflow(5, "ap-9-1", lastWorkflow);
    render(<Details task={9} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open work" }));
    const panel = await screen.findByRole("complementary", { name: "Lane ap-9-1" });
    const lane = within(within(panel).getByRole("region", { name: "Lane ap-9-1" }));
    expect(lane.getByText(en.details.lane.closedNote)).toBeInTheDocument();
    const heading = await lane.findByRole("heading", { name: "Workflow" });
    // The view's panel that holds the workflow's window, and the row that holds it and the conversation.
    const workflow = heading.parentElement!.parentElement!.parentElement!.parentElement!;
    const row = workflow.parentElement!;
    const conversation = await lane.findByRole("region", { name: "Conversation of ap-9-1" });
    expect(row).toHaveClass("flex", "min-h-0", "flex-1", "gap-4");
    expect(workflow).toHaveClass("w-1/3", "shrink-0");
    expect(row).toContainElement(conversation);
    expect(workflow.compareDocumentPosition(conversation) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(lane.queryByRole("radiogroup")).toBeNull();
    expect(lane.queryByRole("button", { name: /^Maximize/ })).toBeNull();
    // Read as the lane left it, once, with no version to follow, and with no composer to message the closed lane.
    expect(await within(conversation).findByText("The tab is in.")).toBeVisible();
    expect(within(conversation).getByText("Add the Conversation tab.")).toBeVisible();
    expect(reads).toEqual(["/api/supervisor/lanes/ap-9-1/conversation"]);
    expect(lane.queryByRole("combobox")).toBeNull();
  });

  it("on a phone shows the closed lane's conversation or its saved workflow under a switch, the conversation first", async () => {
    const t = en.details.lane;
    phoneWindow();
    const reads = serveLeftConversation();
    saveWorkflow(5, "ap-9-1", lastWorkflow);
    render(<Details task={9} />);
    fireEvent.click(await screen.findByRole("tab", { name: "Work" }));
    const lane = within(within(screen.getByRole("tabpanel", { name: "Work" })).getByRole("region", { name: "Lane ap-9-1" }));
    const panels = within(lane.getByRole("radiogroup", { name: t.panelShown }));
    expect(panels.getByRole("radio", { name: t.conversation.title })).toBeChecked();
    const conversation = await lane.findByRole("region", { name: "Conversation of ap-9-1" });
    expect(await within(conversation).findByText("The tab is in.")).toBeVisible();
    expect(lane.queryByRole("heading", { name: "Workflow" })).toBeNull();

    fireEvent.click(panels.getByRole("radio", { name: t.dag.title }));
    expect(await lane.findByRole("heading", { name: "Workflow" })).toBeVisible();
    expect(conversation).not.toBeVisible();
    expect(localStorage.getItem("toodo-lane-narrow-panel")).toBe("workflow");

    // Kept behind the workflow, the conversation shows again as it was read, without a second read.
    fireEvent.click(panels.getByRole("radio", { name: t.conversation.title }));
    expect(conversation).toBeVisible();
    expect(lane.queryByRole("heading", { name: "Workflow" })).toBeNull();
    expect(reads).toEqual(["/api/supervisor/lanes/ap-9-1/conversation"]);
  });

  it("shows the conversation alone of the last lane the task names once it closed, when no lane saved a workflow", async () => {
    const reads = serveLeftConversation();
    listedTasks = [finishedTask(["lane:ap-9-0", "pr:https://github.com/o/r/pull/8", "lane:ap-9-1"])];
    render(<Details task={9} />);
    fireEvent.click(await screen.findByRole("button", { name: "Open work" }));
    const panel = await screen.findByRole("complementary", { name: "Lane ap-9-1" });
    const lane = within(within(panel).getByRole("region", { name: "Lane ap-9-1" }));
    expect(lane.getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
    expect(lane.queryByRole("radiogroup")).toBeNull();
    expect(await lane.findByText("The tab is in.")).toBeVisible();
    expect(lane.queryByRole("combobox")).toBeNull();
    expect(reads).toEqual(["/api/supervisor/lanes/ap-9-1/conversation"]);
  });

  it("shows the closed lane a request names, read only, though the task has a working lane", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const reads: string[] = [];
    const watches: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path.startsWith("/api/supervisor/lanes/ap-7-0/conversation")) {
          reads.push(path);
          const read = { ok: true, conversation: { entries: leftConversation, more: false, state: "idle" } } satisfies LaneConversationReply;
          return Response.json(read);
        }
        if (path.startsWith("/api/lanes/")) {
          watches.push(path);
          return new Response("Toodo API: not found.\n", { status: 404 });
        }
        return taskFilesReply(path) ?? taskChatReply(path) ?? streamOf(snapshot());
      }),
    );
    listedTasks = [chatTask(7)];
    render(<Details task={7} />);
    await screen.findByRole("button", { name: "Open work" });

    // Task 7's lane ap-7-1 works; the request names its earlier lane, which closed.
    act(() => showTaskThread(7 as TaskId, null, "ap-7-0", true));
    const panel = await screen.findByRole("complementary", { name: "Lane ap-7-0" });
    const lane = within(within(panel).getByRole("region", { name: "Lane ap-7-0" }));
    expect(lane.getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
    expect(await lane.findByText("The tab is in.")).toBeVisible();
    expect(lane.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("region", { name: "Lane ap-7-1" })).toBeNull();
    expect(reads).toEqual(["/api/supervisor/lanes/ap-7-0/conversation"]);
    expect(watches).toEqual([]);
  });
});

describe("TaskWithLane of a task's thread", () => {
  it("offers a task's reports and decisions beside a task no lane works on, where the owner writes", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    listedTasks = [chatTask(8)];
    taskChat.thread = chatThread(8);
    taskChat.messages = [report(8, "Tests pass on the branch.")];
    render(<Details task={8} />);

    // From lg up a thread alone starts closed, as every task's work does.
    fireEvent.click(await screen.findByRole("button", { name: "Open work" }));
    const panel = within(await screen.findByRole("complementary", { name: "Reports & decisions of #8" }));
    expect(await panel.findByText("Tests pass on the branch.")).toBeInTheDocument();
    expect(await panel.findByRole("combobox", { name: "Message input" })).toBeInTheDocument();
    expect(panel.queryByRole("radiogroup")).toBeNull();
    expect(screen.getByText("task details")).toBeVisible();
  });

  it("keeps a done task's thread read only, following it up in a channel, unless it waits on an answer", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    listedTasks = [chatTask(8, { status: "done" })];
    taskChat.thread = chatThread(8);
    taskChat.messages = [report(8, "Merged.")];
    const mention = vi.fn();
    const { unmount } = render(
      <MentionInChat value={mention}>
        <Details task={8} />
      </MentionInChat>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open work" }));
    const finished = within(await screen.findByRole("complementary", { name: "Reports & decisions of #8" }));
    expect(await finished.findByText("Merged.")).toBeInTheDocument();
    expect(finished.queryByRole("combobox", { name: "Message input" })).toBeNull();
    fireEvent.click(await finished.findByRole("button", { name: "Mention in channel" }));
    expect(mention).toHaveBeenCalledWith(8, 1);
    unmount();

    // Waiting on an answer, it still starts closed, and once opened takes the answer.
    taskChat.thread = chatThread(8, { awaitingAt: 10, awaitingQuestion: "Which path?" });
    render(<Details task={8} />);
    const open = await screen.findByRole("button", { name: "Open work" });
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(open);
    const waiting = within(await screen.findByRole("complementary", { name: "Reports & decisions of #8" }));
    expect(await waiting.findByRole("combobox", { name: "Message input" })).toBeInTheDocument();
  });

  it("keeps decisions in the lane and opens the work view on the lane for a report link on a wide window", async () => {
    const t = en.details.lane.conversation;
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    listedTasks = [chatTask(7)];
    taskChat.thread = chatThread(7, { awaitingAt: 10, awaitingQuestion: "Which path?" });
    taskChat.messages = [
      report(7, "Tests passed."),
      { ...report(7, "Which path should the view take?"), id: 2, actions: [{ key: "tabs", label: "Tabs" }] },
    ];
    render(<Details task={7} />);

    // Waiting on an answer opens nothing by itself; a request to show the thread opens the view on the lane.
    await screen.findByRole("button", { name: "Open work" });
    expect(screen.queryByRole("complementary")).toBeNull();
    act(() => showTaskThread(7 as TaskId, 1));
    const panel = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(panel.getByRole("region", { name: "Lane ap-7-1" })).toBeInTheDocument();
    const conversation = within(await panel.findByRole("region", { name: "Conversation of ap-7-1" }));
    expect(await conversation.findByText("Which path should the view take?")).toBeInTheDocument();
    expect(panel.queryByRole("radio", { name: "Reports & decisions" })).toBeNull();
    expect(panel.getByRole("combobox", { name: t.message("ap-7-1") })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open work" })).toBeNull();
  });

  it("shows the lane alone, with no switch to the thread, on a wide window", async () => {
    const t = en.details.lane.conversation;
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    listedTasks = [chatTask(7)];
    taskChat.thread = chatThread(7);
    taskChat.messages = [report(7, "Started on the view.")];
    render(<Details task={7} />);
    await openWork();
    const panel = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(panel.getByRole("region", { name: "Lane ap-7-1" })).toBeInTheDocument();
    expect(await panel.findByRole("region", { name: "Conversation of ap-7-1" })).toBeVisible();
    expect(panel.queryByRole("radio", { name: "Reports & decisions" })).toBeNull();
    expect(panel.queryByRole("radio", { name: "Lane" })).toBeNull();
    expect(panel.getByRole("combobox", { name: t.message("ap-7-1") })).toBeInTheDocument();
  });

  it("opens a thread-only task's work on the requested report", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    listedTasks = [chatTask(8)];
    taskChat.thread = chatThread(8);
    taskChat.messages = [report(8, "Which path should the view take?")];
    render(<Details task={8} />);
    await screen.findByRole("button", { name: "Open work" });

    act(() => showTaskThread(8 as TaskId, 1));
    const panel = within(await screen.findByRole("complementary", { name: "Reports & decisions of #8" }));
    const row = (await panel.findByText("Which path should the view take?")).closest("[data-message-id]");
    expect(row).toHaveAttribute("data-message-id", "1");
    await vi.waitFor(() => expect(row).toHaveAttribute("data-highlighted", "true"));
  });

  it("opens the lane a request from the navigation names on its conversation before the first status arrives", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    answerStatus(() => new Promise<Response>(() => {}));
    listedTasks = [chatTask(7)];
    taskChat.thread = chatThread(7);
    render(<Details task={7} />);
    await screen.findByRole("button", { name: "Open work" });

    act(() => showTaskThread(7 as TaskId, null, "ap-7-1"));
    const panel = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    const lane = within(panel.getByRole("region", { name: "Lane ap-7-1" }));
    // Its conversation holds nothing yet, and no status says how the lane is: it says that the lane opens.
    expect(await lane.findByText(en.details.lane.conversation.emptyOpening)).toBeVisible();
    expect(lane.getByRole("combobox", { name: en.details.lane.conversation.message("ap-7-1") })).toBeVisible();
    expect(screen.queryByText(en.settings.supervisorPanel.waiting)).toBeNull();
    expect(screen.queryByText("Reports & decisions")).toBeNull();
    expect(screen.queryByLabelText("Reports & decisions of #7")).toBeNull();
  });

  it.each([
    { width: "wide", panel: '[data-lane-panel="view"]' },
    { width: "narrow", panel: '[data-lane-panel="tab"]:not([hidden])' },
  ])("opens the work area in its first commit when a request is pending on a $width window", async ({ width, panel }) => {
    localStorage.setItem("toodo-server-token", "secret");
    if (width === "narrow") narrowWindow();
    followStatusRecordingPaths();
    listedTasks = [chatTask(7)];
    taskChat.thread = chatThread(7);
    showTaskThread(7 as TaskId, null, "ap-7-1");
    // A child's layout effect runs before the parent's, so the probe sees the first commit of the details.
    const seen: boolean[] = [];
    function Probe() {
      useLayoutEffect(() => {
        seen.push(document.querySelector(panel) !== null);
      }, []);
      return <li>task details</li>;
    }
    renderBare(
      <QueryClientProvider client={new QueryClient()}>
        <ul>
          <TaskWithLane task={7 as TaskId}>
            <Probe />
          </TaskWithLane>
        </ul>
      </QueryClientProvider>,
    );
    expect(seen).toEqual([true]);
  });

  it("below lg opens the Work tab on the lane for a requested report", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    narrowWindow();
    followStatusRecordingPaths();
    listedTasks = [chatTask(7)];
    taskChat.thread = chatThread(7);
    taskChat.messages = [report(7, "Which path should the view take?")];
    render(<Details task={7} />);
    const workTab = await screen.findByRole("tab", { name: "Work" });
    expect(workTab).toHaveAttribute("aria-selected", "false");

    act(() => showTaskThread(7 as TaskId, 1));
    expect(workTab).toHaveAttribute("aria-selected", "true");
    const panel = within(screen.getByRole("tabpanel", { name: "Work" }));
    expect(await panel.findByRole("region", { name: "Conversation of ap-7-1" })).toBeVisible();
    expect(panel.queryByRole("radio", { name: "Reports & decisions" })).toBeNull();
  });

});

describe("LaneView status line", () => {
  // xterm.js loads with the first lane terminal shown; load it once here, outside any test's wait.
  beforeAll(() => import("@/components/lane-watch"));

  const ageText = /^(Updated|Screen as of|Status as of)/;

  it("shows the Live badge and that the view only watches, with no age, while the stream is live and the status fresh", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    liveWatch.on = true;
    followStatusRecordingPaths();
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText("Live")).toBeInTheDocument();
    expect(lane.getByText(en.details.lane.watchOnly)).toBeInTheDocument();
    expect(lane.queryByText(ageText)).toBeNull();
    expect(lane.queryByText(/^Dori has not reported/)).toBeNull();
  });

  it("keeps the stale warning beside the Live badge, with no age", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    liveWatch.on = true;
    followStatusRecordingPaths(undefined, Date.now() - 10 * 60_000);
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText("Live")).toBeInTheDocument();
    const warning = lane.getByText(/^Dori has not reported for /);
    expect(warning).toHaveAttribute("role", "status");
    expect(warning).toHaveClass("text-destructive");
    expect(lane.queryByText(ageText)).toBeNull();
  });

  it("labels a recent screen's age as the screen's", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    expect(await lane.findByText(/^Screen as of .* ago$/)).toBeInTheDocument();
  });

  it("marks the recent screen as connecting, beside its age, until the watch goes live", async () => {
    const watch = serveWatches();
    render(<Details task={7} />);
    await openWork();
    const lane = within(await screen.findByRole("complementary", { name: "Lane ap-7-1" }));
    await vi.waitFor(() => expect(watch.streams).toHaveLength(1));
    expect(lane.getByText(en.details.lane.connecting)).toBeInTheDocument();
    expect(lane.getByText(/^Screen as of .* ago$/)).toBeInTheDocument();

    watch.send({ type: "ready" });
    expect(await lane.findByText("Live")).toBeInTheDocument();
    expect(lane.queryByText(en.details.lane.connecting)).toBeNull();
  });

  it("labels the age of a screen not yet read as the status's", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths({ error: "no pane" });
    render(<Details task={7} />);
    await openWork();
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

describe("LaneWatch", () => {
  it("measures its cell again once its font loaded, unless it was closed first", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    const loads: { face: string; loaded: () => void }[] = [];
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        check: () => false,
        load: (face: string) => new Promise<void>((loaded) => loads.push({ face, loaded })),
      },
    });
    try {
      const shown = (key: string) => {
        const rendered = render(<LaneWatch laneKey={key} label="Live screen" onReady={() => {}} onEnd={() => {}} />);
        const terminal = FakeTerminal.last;
        if (terminal === undefined) throw new Error("Missing live terminal");
        return { terminal, family: terminal.options.fontFamily, unmount: rendered.unmount };
      };
      const closed = shown("ap-8-1");
      closed.unmount();
      const open = shown("ap-7-1");
      expect(loads.map((load) => load.face.startsWith("bold "))).toEqual([false, true, false, true]);
      // The closed terminal's font loads first, so it has been left alone by the time the open one measured again.
      for (const load of loads) load.loaded();
      await vi.waitFor(() => expect(open.terminal.options.fontFamily).toBe(`${String(open.family)}, monospace`));
      expect(closed.terminal.options.fontFamily).toBe(closed.family);
    } finally {
      Reflect.deleteProperty(document, "fonts");
    }
  });

  it("draws with WebGL until its context is lost", () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    render(<LaneWatch laneKey="ap-7-1" label="Live screen" onReady={() => {}} onEnd={() => {}} />);
    const webgl = FakeTerminal.last?.addons.find((addon) => addon instanceof FakeWebglAddon);
    if (webgl === undefined) throw new Error("Missing WebGL addon");
    expect(webgl.disposed).toBe(false);
    webgl.loseContext();
    expect(webgl.disposed).toBe(true);
  });
});

describe("LaneWatch on the alternate screen", () => {
  /**
   * Shows lane ap-7-1's watch with a drawn screen of ten-pixel lines once its lease is granted, its scroll actions
   * answered by `reply`; returns the terminal, its screen, the lines of each scroll posted, and how often the watch
   * ended.
   */
  async function watchScrolls(reply: () => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
    localStorage.setItem("toodo-server-token", "secret");
    const scrolls: number[] = [];
    let streams = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if (path.startsWith("/api/supervisor/status")) return streamOf(snapshot());
        if (path.endsWith("/watch")) return Response.json({ id: "watch-1", ticket: "ticket-1", expiresAt: 1_800_000_000_000 });
        if (path.endsWith("/actions")) {
          const action = JSON.parse(String(init.body)) as { type: string; lines?: number };
          if (action.type !== "scroll") return new Response(null, { status: 204 });
          scrolls.push(action.lines ?? 0);
          return reply();
        }
        streams += 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }),
    );
    const onEnd = vi.fn();
    render(<LaneWatch laneKey="ap-7-1" label="Live screen" onReady={() => {}} onEnd={onEnd} />);
    const terminal = FakeTerminal.last;
    const view = screen.getByRole("group", { name: "Live screen" });
    if (terminal === undefined) throw new Error("Missing live terminal");
    const terminalScreen = document.createElement("div");
    terminalScreen.className = "xterm-screen";
    vi.spyOn(terminalScreen, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 240));
    view.append(terminalScreen);
    // The stream is asked for once the lease was granted, and so its session exists.
    await vi.waitFor(() => expect(streams).toBe(1));
    return { terminal, terminalScreen, scrolls, onEnd };
  }

  const wheel = (target: Element, deltaY: number, deltaX = 0) =>
    fireEvent.wheel(target, { deltaY, deltaX, deltaMode: WheelEvent.DOM_DELTA_LINE });

  /** Drags one finger on `target` from `from` to each of `to`, in client y, and lifts it. */
  const drag = (target: Element, from: number, to: number[]) => {
    const at = (y: number) => [{ identifier: 1, clientX: 50, clientY: y }];
    fireEvent.touchStart(target, { touches: at(from), changedTouches: at(from) });
    for (const y of to) fireEvent.touchMove(target, { touches: at(y), changedTouches: at(y) });
    fireEvent.touchEnd(target, { touches: [], changedTouches: at(to.at(-1) ?? from) });
  };

  it("scrolls the agent's history with the wheel through the watch, and leaves the main screen's wheel to the room", async () => {
    const { terminal, terminalScreen, scrolls } = await watchScrolls();
    expect(wheel(terminalScreen, -3)).toBe(true);
    expect(scrolls).toEqual([]);

    terminal.switchBuffer("alternate");
    expect(wheel(terminalScreen, -3)).toBe(false);
    await vi.waitFor(() => expect(scrolls).toEqual([-3]));
    // A trackpad's smooth movement carries its fractions: 15 pixels is a line and a half.
    expect(fireEvent.wheel(terminalScreen, { deltaY: 15, deltaMode: WheelEvent.DOM_DELTA_PIXEL })).toBe(false);
    await vi.waitFor(() => expect(scrolls).toEqual([-3, 1]));
    fireEvent.wheel(terminalScreen, { deltaY: 5, deltaMode: WheelEvent.DOM_DELTA_PIXEL });
    await vi.waitFor(() => expect(scrolls).toEqual([-3, 1, 1]));
    expect(wheel(terminalScreen, 0, 4)).toBe(true);

    terminal.switchBuffer("normal");
    expect(wheel(terminalScreen, -3)).toBe(true);
    expect(scrolls).toEqual([-3, 1, 1]);
  });

  it("gathers the wheel's steps while a scroll is out, dropping those queued the other way on a turn", async () => {
    const replies: ((response: Response) => void)[] = [];
    const { terminal, terminalScreen, scrolls } = await watchScrolls(() => new Promise((resolve) => replies.push(resolve)));
    terminal.switchBuffer("alternate");
    wheel(terminalScreen, -2);
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    wheel(terminalScreen, -30);
    wheel(terminalScreen, -30);
    replies[0]?.(new Response(null, { status: 204 }));
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(scrolls).toEqual([-2, -50]);

    wheel(terminalScreen, -4);
    wheel(terminalScreen, 3);
    replies[1]?.(new Response(null, { status: 204 }));
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    expect(scrolls).toEqual([-2, -50, 3]);
    replies[2]?.(new Response(null, { status: 204 }));
  });

  it("scrolls the agent's history with a finger dragging up and down, leaving a sideways drag to the room", async () => {
    const { terminal, terminalScreen, scrolls } = await watchScrolls();
    terminal.switchBuffer("alternate");
    drag(terminalScreen, 100, [70]);
    await vi.waitFor(() => expect(scrolls).toEqual([3]));
    drag(terminalScreen, 100, [125]);
    await vi.waitFor(() => expect(scrolls).toEqual([3, -2]));

    const at = (x: number, y: number) => [{ identifier: 2, clientX: x, clientY: y }];
    fireEvent.touchStart(terminalScreen, { touches: at(50, 100), changedTouches: at(50, 100) });
    expect(fireEvent.touchMove(terminalScreen, { touches: at(90, 90), changedTouches: at(90, 90) })).toBe(true);
    expect(fireEvent.touchMove(terminalScreen, { touches: at(90, 40), changedTouches: at(90, 40) })).toBe(true);
    fireEvent.touchEnd(terminalScreen, { touches: [], changedTouches: at(90, 40) });
    expect(scrolls).toEqual([3, -2]);
  });

  it("leaves the wheel and a finger to the room once the server refused a scroll as unknown, watching on", async () => {
    const { terminal, terminalScreen, scrolls, onEnd } = await watchScrolls(
      () => new Response("Toodo API: unknown action.\n", { status: 400 }),
    );
    terminal.switchBuffer("alternate");
    expect(wheel(terminalScreen, -3)).toBe(false);
    await vi.waitFor(() => expect(wheel(terminalScreen, -3)).toBe(true));
    drag(terminalScreen, 100, [40]);
    expect(scrolls).toEqual([-3]);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("keeps scrolling after a scroll refused for now, watching on", async () => {
    let status = 409;
    const { terminal, terminalScreen, scrolls, onEnd } = await watchScrolls(
      () => (status === 409 ? new Response("Toodo API: busy.\n", { status }) : new Response(null, { status })),
    );
    terminal.switchBuffer("alternate");
    wheel(terminalScreen, -3);
    await vi.waitFor(() => expect(scrolls).toEqual([-3]));
    status = 204;
    // Steps given while the refused scroll is still out gather into the next, so each later one is positive.
    await vi.waitFor(() => {
      wheel(terminalScreen, 1);
      expect(scrolls.length).toBeGreaterThan(1);
    });
    expect(scrolls.slice(1).every((lines) => lines > 0)).toBe(true);
    expect(onEnd).not.toHaveBeenCalled();
  });
});

/**
 * Signs in and serves the status stream with lane ap-7-1 working and the task's files (`taskFiles`), and grants each
 * watch of it a lease of its own whose stream stays open until `send` writes to it; returns the watches asked for and
 * the streams opened.
 */
function serveWatches() {
  localStorage.setItem("toodo-server-token", "secret");
  const watches: string[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit = {}) => {
      const answered = taskFilesReply(path) ?? taskChatReply(path) ?? conversationReply(path);
      if (answered !== undefined) return answered;
      if (path.startsWith("/api/supervisor/status")) return streamOf(snapshot());
      if (path.endsWith("/actions")) return new Response(null, { status: 204 });
      if (path.endsWith("/watch")) {
        watches.push(path);
        return Response.json({ id: `watch-${watches.length}`, ticket: `ticket-${watches.length}`, expiresAt: 1_800_000_000_000 });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }),
  );
  return {
    watches,
    streams,
    /** Writes `event` to the stream opened last, as the server sends it. */
    send(
      event: { type: "ready" } | { type: "size"; cols: number; rows: number } | { type: "closed"; reason: LaneTerminalCloseReason },
    ) {
      streams.at(-1)?.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
    },
  };
}

describe("LaneView reconnecting its watch", () => {
  // xterm.js loads with the first lane terminal shown; load it once here, outside any test's wait.
  beforeAll(() => import("@/components/lane-watch"));
  afterEach(() => {
    vi.useRealTimers();
  });

  const t = en.details.lane;

  /** Shows lane ap-7-1 alone and waits for its first watch to go live. */
  async function showLive() {
    const lane = serveWatches();
    render(
      <ul>
        <LoneLane laneKey="ap-7-1" />
      </ul>,
    );
    await showTerminal();
    await vi.waitFor(() => expect(lane.streams).toHaveLength(1));
    lane.send({ type: "ready" });
    expect(await screen.findByText("Live")).toBeInTheDocument();
    return lane;
  }

  it("watches anew after a lost watch, showing the recent screen as reconnecting meanwhile, and goes live again", async () => {
    const lane = await showLive();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    lane.send({ type: "closed", reason: "lost" });
    // Testing Library's waits poll on the faked clock; Vitest's knows it.
    await vi.waitFor(() => expect(screen.getByText(t.watchRetrying.lost)).toHaveAttribute("role", "status"));
    expect(screen.getByLabelText("Recent screen of ap-7-1")).toHaveTextContent("$ npm test");
    expect(screen.queryByText("Live")).toBeNull();
    expect(lane.watches).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(lane.streams).toHaveLength(2));
    expect(lane.watches).toEqual(["/api/lanes/ap-7-1/terminal/watch", "/api/lanes/ap-7-1/terminal/watch"]);
    lane.send({ type: "ready" });
    expect(await screen.findByText("Live")).toBeInTheDocument();
    expect(screen.queryByText(t.watchRetrying.lost)).toBeNull();
    expect(screen.queryByRole("button", { name: t.reconnect })).toBeNull();
  });

  it("watches anew at once when the browser comes back online", async () => {
    const lane = await showLive();
    lane.send({ type: "closed", reason: "overflow" });
    expect(await screen.findByText(t.watchRetrying.overflow)).toBeInTheDocument();

    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(lane.streams).toHaveLength(2));
    lane.send({ type: "ready" });
    expect(await screen.findByText("Live")).toBeInTheDocument();
  });

  it("says why a watch ended for good and watches anew only on Reconnect", async () => {
    const lane = await showLive();
    lane.send({ type: "closed", reason: "revoked" });
    expect(await screen.findByText(t.watchEnded.revoked)).toHaveAttribute("role", "status");
    expect(screen.getByLabelText("Recent screen of ap-7-1")).toHaveTextContent("$ npm test");
    window.dispatchEvent(new Event("online"));
    expect(lane.watches).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: t.reconnect }));
    await vi.waitFor(() => expect(lane.streams).toHaveLength(2));
    expect(lane.watches).toHaveLength(2);
    expect(screen.queryByText(t.watchEnded.revoked)).toBeNull();
    lane.send({ type: "ready" });
    expect(await screen.findByText("Live")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.reconnect })).toBeNull();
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

  it("shows a closed lane's conversation read only, without following the status", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    const { paths, watches } = followStatusRecordingPaths();
    render(
      <ul>
        <LoneLane laneKey="solo-0" closed />
      </ul>,
    );
    const lane = within(screen.getByRole("region", { name: "Lane solo-0" }));
    expect(lane.getByText(en.details.lane.closedConversationNote)).toBeInTheDocument();
    expect(lane.queryByRole("combobox")).toBeNull();
    expect(paths).toEqual([]);
    expect(watches).toEqual([]);
  });

  it("shows the lane's conversation while the first snapshot is awaited, and why the status could not be read under it", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    followStatusRecordingPaths();
    answerStatus(async () => new Response("Toodo API: supervisor unavailable.\n", { status: 503 }));
    render(
      <ul>
        <LoneLane laneKey="solo" />
      </ul>,
    );
    const lane = within(screen.getByRole("region", { name: "Lane solo" }));
    expect(await lane.findByText(en.details.lane.conversation.emptyOpening)).toBeVisible();
    expect(lane.getByRole("combobox", { name: en.details.lane.conversation.message("solo") })).toBeVisible();
    expect(await lane.findByRole("alert")).toHaveTextContent(en.settings.supervisorPanel.streamFailed(503));
  });
});
