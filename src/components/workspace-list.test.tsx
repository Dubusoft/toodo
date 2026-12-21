import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderInto, screen, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WorkspaceList, WorkspaceLoadError } from "@/components/workspace-list";
import type { ChatThread, Task, TaskId, Workspace } from "@/lib/bindings";
import type { SupervisorLane, SupervisorStatusSnapshot } from "@/lib/supervisor-status";

const mutation = { mutate: vi.fn(), isPending: false, isError: false };
const query = <T,>(data: T) => ({ data, isPending: false, isError: false });
let workspaces: Workspace[] = [];
let tasks: Task[] = [];
let threads: ChatThread[] = [];
// Set, the workspaces fail to load with it, and loading them again calls `refetch`.
let loadError: Error | null = null;
const refetch = vi.fn();

vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queries")>()),
  useWorkspaces: () =>
    loadError === null ? query(workspaces) : { data: undefined, isPending: false, isError: true, error: loadError, refetch },
  useTasks: () => query(tasks),
  useChatThreads: () => query(threads),
  useCreateWorkspace: () => mutation,
  useDeleteWorkspace: () => mutation,
}));

// Dori never reported unless a test sets a snapshot, so the server is the only machine.
let snapshot: SupervisorStatusSnapshot | null = null;
vi.mock("@/web/supervisor-status", () => ({ useSupervisorStatus: () => ({ snapshot, error: null }) }));

beforeAll(() => {
  // jsdom has no modal dialogs; Astryx Dialog opens its <dialog> with showModal.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

beforeEach(() => {
  workspaces = [];
  tasks = [];
  threads = [];
  snapshot = null;
  loadError = null;
  mutation.mutate.mockClear();
  refetch.mockClear();
});

/** Renders `ui` with a query client, which an added machine's menu uses. */
const render = (ui: ReactNode) => renderInto(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

/** Renders the list and opens the new workspace dialog with the add button `opener` (the server's, by default). */
function openNewWorkspace(opener = "Add a workspace on Local") {
  render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: opener }));
  return screen.getByRole("dialog", { name: "New workspace" });
}

describe("New workspace", () => {
  it("adds a workspace with only a name, on the machine whose add button opened it", () => {
    const dialog = openNewWorkspace();
    const add = within(dialog).getByRole("button", { name: "Add workspace" });
    // Astryx buttons are disabled through aria-disabled.
    expect(add).toHaveAttribute("aria-disabled", "true");

    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "notes" } });
    fireEvent.click(add);

    expect(mutation.mutate).toHaveBeenCalledWith(
      { name: "notes", description: null, repository: null, machine: "local" },
      expect.anything(),
    );
  });

  it("adds a workspace on no machine from the Machine not set group", () => {
    workspaces = [{ id: 1, name: "ops", description: null, repository: null, machine: null, archivedAt: null }];
    const dialog = openNewWorkspace("Add a workspace with no machine");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "notes" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add workspace" }));

    expect(mutation.mutate).toHaveBeenCalledWith(
      { name: "notes", description: null, repository: null, machine: null },
      expect.anything(),
    );
  });

  it("adds a workspace with a description and a repository reference, trimmed", () => {
    const dialog = openNewWorkspace();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: " site " } });
    fireEvent.change(within(dialog).getByLabelText("Description"), { target: { value: "The **website**\n" } });
    fireEvent.change(within(dialog).getByLabelText("Repository"), { target: { value: " o/site " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add workspace" }));

    expect(mutation.mutate).toHaveBeenCalledWith(
      { name: "site", description: "The **website**", repository: "o/site", machine: "local" },
      expect.anything(),
    );
  });

  it("starts on the runner whose add button opened it, offering the server and each runner Dori knows", async () => {
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [],
      machines: [
        { label: "local", state: "connected", version: null, sample: null },
        { label: "mac-mini", state: "connected", version: null, sample: null },
      ],
    };
    const dialog = openNewWorkspace("Add a workspace on mac-mini");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "site" } });
    fireEvent.click(within(dialog).getByRole("combobox", { name: /Machine/ }));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Not set (by its lanes)",
      // jsdom opens the page at localhost, the server's own host.
      "Local",
      "mac-mini",
    ]);
    expect(screen.getByRole("option", { name: "mac-mini" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("option", { name: "mac-mini" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add workspace" }));

    expect(mutation.mutate).toHaveBeenCalledWith(
      { name: "site", description: null, repository: null, machine: "mac-mini" },
      expect.anything(),
    );
  });

  it("closes on Escape and gives the focus back to the button that opened it", () => {
    const dialog = openNewWorkspace();
    const name = within(dialog).getByLabelText("Name");
    expect(name).toHaveFocus();

    fireEvent.keyDown(name, { key: "Escape" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a workspace on Local" })).toHaveFocus();
    expect(mutation.mutate).not.toHaveBeenCalled();
  });
});

describe("Workspace list", () => {
  it("is headed Machines, whose add button opens Add a computer at once, with each workspace under its machine or Machine not set", () => {
    workspaces = [
      { id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null },
      { id: 2, name: "ops", description: null, repository: null, machine: null, archivedAt: null },
    ];
    // The dialog asks the server for its machines; that answer does not matter here.
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);

    const list = screen.getByRole("region", { name: "Machines" });
    expect(within(list).queryByText("Workspaces")).toBeNull();
    fireEvent.click(within(list).getByRole("button", { name: "Add machine" }));
    expect(screen.getByRole("dialog", { name: "Add a computer" })).toBeInTheDocument();
    vi.unstubAllGlobals();
    expect(within(screen.getByRole("listitem", { name: "Machine Local" })).getByRole("button", { name: /^toodo/ })).toBeInTheDocument();
    expect(within(screen.getByRole("listitem", { name: "Machine not set" })).getByRole("button", { name: /^ops/ })).toBeInTheDocument();
  });

  it("opens Dori's setup instead while Dori is not set up, which adding a machine needs first", () => {
    const onSetUpDori = vi.fn();
    render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} onSetUpDori={onSetUpDori} />);

    fireEvent.click(screen.getByRole("button", { name: "Add machine" }));
    expect(onSetUpDori).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("counts the working lanes on each workspace and machine row with a still number, and shows no count where none works", () => {
    workspaces = [
      { id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null },
      { id: 2, name: "ops", description: null, repository: null, machine: "local", archivedAt: null },
      { id: 3, name: "site", description: null, repository: null, machine: "local", archivedAt: null },
    ];
    tasks = [
      { id: 10, workspaceId: 1 },
      { id: 11, workspaceId: 1 },
      { id: 12, workspaceId: 1 },
      { id: 13, workspaceId: 2 },
    ] as Task[];
    const lane = (key: string, task: number, status: SupervisorLane["status"]): SupervisorLane => ({
      key, status, task, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
    });
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [lane("a", 10, "working"), lane("b", 11, "working"), lane("c", 12, "paused"), lane("d", 13, "paused")],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);

    const machine = screen.getByRole("listitem", { name: "Machine Local" });
    const rowOf = (name: string) => within(machine).getByRole("button", { name }).parentElement!;
    const count = within(rowOf("toodo")).getByRole("img", { name: "2 agents working" });
    expect(count).toHaveTextContent("2");
    expect(count.querySelector("[aria-hidden]")).toBeNull();
    expect(within(rowOf("ops")).queryByRole("img", { name: /working/ })).toBeNull();
    expect(within(rowOf("site")).queryByRole("img", { name: /working/ })).toBeNull();
    expect(within(machine.firstElementChild as HTMLElement).getByRole("img", { name: "2 agents working" })).toBeInTheDocument();
  });

  it("marks a working lane with its typing dots alone, and every other lane with its status chip", () => {
    workspaces = [{ id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null }];
    tasks = [{ id: 10, workspaceId: 1 }, { id: 11, workspaceId: 1 }] as Task[];
    const lane = (key: string, task: number, status: SupervisorLane["status"]): SupervisorLane => ({
      key, status, task, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
    });
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [lane("a", 10, "working"), lane("b", 11, "paused")],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);

    const working = screen.getByRole("button", { name: "Show lane a" });
    expect(within(working).getByRole("img", { name: "Working" })).toBeInTheDocument();
    expect(within(working).queryByText("Working")).toBeNull();
    const paused = screen.getByRole("button", { name: "Show lane b" });
    expect(within(paused).getByText("Paused")).toBeInTheDocument();
    expect(within(paused).queryByRole("img", { name: "Working" })).toBeNull();
  });

  it("names a lane by its task's number and title, and a lane with no task by its key", () => {
    workspaces = [{ id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null }];
    tasks = [{ id: 10, workspaceId: 1, title: "Show task titles in the navigation" }] as Task[];
    const lane = (key: string, task: number | null): SupervisorLane => ({
      key, status: "working", task, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
    });
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [lane("ap-10-1", 10), lane("solo", null)],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);

    expect(screen.getByRole("button", { name: "Show lane ap-10-1" })).toHaveTextContent("#10 Show task titles in the navigation");
    const solo = screen.getByRole("button", { name: "Show lane solo" });
    expect(solo).toHaveTextContent("solo");
    expect(solo.querySelector("[data-lane-title]")).toBeNull();
  });

  it("flags a lane whose screen asks with the chat's decision mark in place of its dots or chip, until it no longer asks", () => {
    workspaces = [{ id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null }];
    tasks = [{ id: 10, workspaceId: 1 }, { id: 11, workspaceId: 1 }] as Task[];
    const lane = (key: string, task: number, status: SupervisorLane["status"]): SupervisorLane => ({
      key, status, task, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
    });
    const setLanes = (lanes: SupervisorLane[]) => {
      snapshot = { at: Date.now(), status: [], quota: null, lanes, machines: [{ label: "local", state: "connected", version: null, sample: null }] };
    };
    setLanes([{ ...lane("a", 10, "working"), asking: true }, { ...lane("b", 11, "paused"), asking: true }]);
    const { rerender } = render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);

    const row = (key: string) => screen.getByRole("button", { name: `Show lane ${key}` });
    expect(within(row("a")).getByRole("img", { name: "Needs answer" })).toHaveAttribute("data-lane-answer");
    expect(within(row("a")).queryByRole("img", { name: "Working" })).toBeNull();
    expect(within(row("b")).getByRole("img", { name: "Needs answer" })).toBeInTheDocument();
    expect(within(row("b")).queryByText("Paused")).toBeNull();

    setLanes([lane("a", 10, "working"), lane("b", 11, "paused")]);
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />
      </QueryClientProvider>,
    );
    expect(within(row("a")).queryByRole("img", { name: "Needs answer" })).toBeNull();
    expect(within(row("a")).getByRole("img", { name: "Working" })).toBeInTheDocument();
    expect(within(row("b")).queryByRole("img", { name: "Needs answer" })).toBeNull();
    expect(within(row("b")).getByText("Paused")).toBeInTheDocument();
  });

  it("shows the Agents card's answer line, not that it works, for a working lane that waits on an answer", () => {
    workspaces = [{ id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null }];
    tasks = [{ id: 10, workspaceId: 1 }] as Task[];
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [
        {
          key: "a", status: "working", task: 10, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
          asking: true, report: { kind: "progress", text: "Working", at: 1 },
        },
      ],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);

    const row = screen.getByRole("button", { name: "Show lane a" });
    expect(within(row).getByText("Waiting for your answer.")).toBeInTheDocument();
    expect(within(row).queryByText("Working")).toBeNull();
  });

  it("flags the lane of a task whose thread waits on an answer, not a closed earlier lane of it, until it is answered", () => {
    workspaces = [{ id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null }];
    tasks = [{ id: 10, workspaceId: 1 }] as Task[];
    const lane = (key: string, status: SupervisorLane["status"]): SupervisorLane => ({
      key, status, task: 10, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
    });
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [lane("ap-10-1", "closed"), lane("ap-10-2", "working")],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    const thread = { id: 100, channelId: 1, title: "", taskId: 10, awaitingAt: 1000, lastMessageAt: null } as ChatThread;
    threads = [thread];
    const { rerender } = render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);

    const row = (key: string) => screen.getByRole("button", { name: `Show lane ${key}` });
    expect(within(row("ap-10-2")).getByRole("img", { name: "Needs answer" })).toBeInTheDocument();
    expect(within(row("ap-10-2")).queryByRole("img", { name: "Working" })).toBeNull();
    expect(within(row("ap-10-1")).getByText("Closed")).toBeInTheDocument();
    expect(within(row("ap-10-1")).queryByRole("img", { name: "Needs answer" })).toBeNull();

    threads = [{ ...thread, awaitingAt: null }];
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />
      </QueryClientProvider>,
    );
    expect(within(row("ap-10-2")).queryByRole("img", { name: "Needs answer" })).toBeNull();
    expect(within(row("ap-10-2")).getByRole("img", { name: "Working" })).toBeInTheDocument();
  });

  it("keeps a lane that waits on an answer listed, with its flag, under a folded machine", () => {
    workspaces = [{ id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null }];
    tasks = [{ id: 10, workspaceId: 1 }, { id: 11, workspaceId: 1 }] as Task[];
    const lane = (key: string, task: number, status: SupervisorLane["status"]): SupervisorLane => ({
      key, status, task, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
    });
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [{ ...lane("a", 10, "paused"), asking: true }, lane("b", 11, "closed")],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    localStorage.setItem("toodo-collapsed-machines", JSON.stringify(["local"]));
    onTestFinished(() => localStorage.removeItem("toodo-collapsed-machines"));
    render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />);

    expect(screen.getByRole("button", { name: "Expand Local" })).toHaveAttribute("aria-expanded", "false");
    expect(within(screen.getByRole("button", { name: "Show lane a" })).getByRole("img", { name: "Needs answer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show lane b" })).toBeNull();
  });

  it("marks the lane being viewed, by its key or by its task, as current and no other", () => {
    workspaces = [{ id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null }];
    tasks = [{ id: 10, workspaceId: 1 }, { id: 11, workspaceId: 1 }] as Task[];
    const lane = (key: string, task: number): SupervisorLane => ({
      key, status: "paused", task, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
    });
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [lane("a", 10), lane("b", 11)],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    const current = () => screen.queryAllByRole("button", { name: /^Show lane/ }).filter((b) => b.getAttribute("aria-current") === "true").map((b) => b.getAttribute("aria-label"));
    const { rerender } = render(<WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} viewing={{ lane: "b" }} />);
    expect(current()).toEqual(["Show lane b"]);

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} viewing={{ task: 10 as TaskId }} />
      </QueryClientProvider>,
    );
    expect(current()).toEqual(["Show lane a"]);

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceList selectedId={null} onSelect={() => {}} onShowLane={() => {}} />
      </QueryClientProvider>,
    );
    expect(current()).toEqual([]);
  });

  it("shows each workspace with its repository reference", () => {
    workspaces = [
      { id: 1, name: "toodo", description: null, repository: "dev-bokdong/toodo", machine: null, archivedAt: null },
      { id: 2, name: "ops", description: "Server chores", repository: null, machine: null, archivedAt: null },
    ];
    render(<WorkspaceList selectedId={1} onSelect={() => {}} onShowLane={() => {}} />);

    const toodo = screen.getByRole("button", { name: /^toodo/ });
    expect(toodo).toHaveAttribute("aria-current", "true");
    expect(toodo).toHaveTextContent("dev-bokdong/toodo");
    expect(screen.getByRole("button", { name: /^ops/ })).toHaveTextContent(/^ops$/);
  });
});

describe("Workspace load error", () => {
  it("shows nothing when the workspaces load", () => {
    render(<WorkspaceLoadError />);

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why the workspaces failed to load, and loads them again with Retry now", () => {
    loadError = new Error("database is locked");
    render(<WorkspaceLoadError />);

    expect(screen.getByRole("alert")).toHaveTextContent("database is locked");
    fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    expect(refetch).toHaveBeenCalledOnce();
  });
});
