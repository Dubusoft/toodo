import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render as renderInto, screen, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceList, WorkspaceLoadError } from "@/components/workspace-list";
import type { Task, Workspace } from "@/lib/bindings";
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

/** Renders `ui` with a query client. */
const render = (ui: ReactNode) => renderInto(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

/** Renders the list and opens the new workspace dialog with the heading's add button. */
function openNewWorkspace() {
  render(<WorkspaceList selectedId={null} onSelect={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Add workspace" }));
  return screen.getByRole("dialog", { name: "New workspace" });
}

const lane = (key: string, task: number, status: SupervisorLane["status"]): SupervisorLane => ({
  key, status, task, machine: "local", model: null, ageMin: 1, progress: null, screen: null,
});

describe("New workspace", () => {
  it("adds a workspace with only a name, on no machine", () => {
    const dialog = openNewWorkspace();
    const add = within(dialog).getByRole("button", { name: "Add workspace" });
    // Astryx buttons are disabled through aria-disabled.
    expect(add).toHaveAttribute("aria-disabled", "true");

    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "notes" } });
    fireEvent.click(add);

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
      { name: "site", description: "The **website**", repository: "o/site", machine: null },
      expect.anything(),
    );
  });

  it("offers the server and each runner Dori knows, and adds the workspace on the one picked", async () => {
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
    const dialog = openNewWorkspace();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "site" } });
    fireEvent.click(within(dialog).getByRole("combobox", { name: /Machine/ }));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Not set",
      // jsdom opens the page at localhost, the server's own host.
      "Local",
      "mac-mini",
    ]);
    expect(screen.getByRole("option", { name: "Not set" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("option", { name: "mac-mini" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add workspace" }));

    expect(mutation.mutate).toHaveBeenCalledWith(
      { name: "site", description: null, repository: null, machine: "mac-mini" },
      expect.anything(),
    );
  });

  it("closes on Escape and gives the focus back to the add button", () => {
    const dialog = openNewWorkspace();
    const name = within(dialog).getByLabelText("Name");
    expect(name).toHaveFocus();

    fireEvent.keyDown(name, { key: "Escape" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add workspace" })).toHaveFocus();
    expect(mutation.mutate).not.toHaveBeenCalled();
  });
});

describe("Workspace list", () => {
  it("is headed Workspaces and lists every workspace flat, in the list's order, with no machine rows", () => {
    workspaces = [
      { id: 2, name: "ops", description: null, repository: null, machine: null, archivedAt: null },
      { id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null },
      { id: 3, name: "site", description: null, repository: null, machine: "mac-mini", archivedAt: null },
    ];
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    render(<WorkspaceList selectedId={null} onSelect={() => {}} />);

    const region = screen.getByRole("region", { name: "Workspaces" });
    expect(screen.queryByRole("region", { name: "Machines" })).toBeNull();
    const list = within(region).getByRole("list");
    expect(within(list).getAllByRole("listitem").map((item) => within(item).getAllByRole("button")[0]!.textContent)).toEqual([
      "ops",
      "toodo",
      "site",
    ]);
    expect(within(region).queryByRole("button", { name: "Add machine" })).toBeNull();
    expect(within(region).queryByRole("listitem", { name: /^Machine/ })).toBeNull();
  });

  it("counts the working lanes on each workspace row with a still number, and shows no count where none works", () => {
    workspaces = [
      { id: 1, name: "toodo", description: null, repository: null, machine: "local", archivedAt: null },
      { id: 2, name: "ops", description: null, repository: null, machine: null, archivedAt: null },
      { id: 3, name: "site", description: null, repository: null, machine: null, archivedAt: null },
    ];
    tasks = [
      { id: 10, workspaceId: 1 },
      { id: 11, workspaceId: 1 },
      { id: 12, workspaceId: 1 },
      { id: 13, workspaceId: 2 },
    ] as Task[];
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [lane("a", 10, "working"), lane("b", 11, "working"), lane("c", 12, "paused"), lane("d", 13, "paused")],
      machines: [{ label: "local", state: "connected", version: null, sample: null }],
    };
    render(<WorkspaceList selectedId={null} onSelect={() => {}} />);

    const rowOf = (name: string) => screen.getByRole("button", { name }).parentElement!;
    const count = within(rowOf("toodo")).getByRole("img", { name: "2 agents working" });
    expect(count).toHaveTextContent("2");
    expect(within(rowOf("ops")).queryByRole("img", { name: /working/ })).toBeNull();
    expect(within(rowOf("site")).queryByRole("img", { name: /working/ })).toBeNull();
    // No lane rows are listed.
    expect(screen.queryByRole("button", { name: /^Show lane/ })).toBeNull();
  });

  it("shows each workspace with its repository reference", () => {
    workspaces = [
      { id: 1, name: "toodo", description: null, repository: "dev-bokdong/toodo", machine: null, archivedAt: null },
      { id: 2, name: "ops", description: "Server chores", repository: null, machine: null, archivedAt: null },
    ];
    render(<WorkspaceList selectedId={1} onSelect={() => {}} />);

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
