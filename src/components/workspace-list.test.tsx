import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderInto, screen, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceList, WorkspaceLoadError } from "@/components/workspace-list";
import type { Task, TaskId, Workspace } from "@/lib/bindings";
import type { SupervisorLane, SupervisorStatusSnapshot } from "@/lib/supervisor-status";

const mutation = { mutate: vi.fn(), isPending: false, isError: false };
const query = <T,>(data: T) => ({ data, isPending: false, isError: false });
let workspaces: Workspace[] = [];
let tasks: Task[] = [];
// Set, the workspaces fail to load with it, and loading them again calls `refetch`.
let loadError: Error | null = null;
const refetch = vi.fn();

vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queries")>()),
  useWorkspaces: () =>
    loadError === null ? query(workspaces) : { data: undefined, isPending: false, isError: true, error: loadError, refetch },
  useTasks: () => query(tasks),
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
