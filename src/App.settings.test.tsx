import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, onTestFinished } from "vitest";
import type { Guideline } from "@/lib/bindings";
import { formatFull, formatWhen } from "@/lib/timeline";
import { fetchDoriConfig } from "@/web/dori-config";
import {
  findAlert,
  herdr,
  mocked,
  mockedEvents,
  openDetails,
  openSettings,
  renderApp,
  renderWorkspace,
  row,
  setUpApp,
  showSettings,
  task,
  taskList,
  toodo,
} from "@/test/app";

// By default the server runs without Dori: it answers /api/dori/config with 404. The default
// implementation survives vi.resetAllMocks, so a test that needs Dori overrides it for itself.
vi.mock("@/web/dori-config", async (original) => {
  const { ApiFailure } = await import("@/web/session");
  return {
    ...(await original<typeof import("@/web/dori-config")>()),
    fetchDoriConfig: vi.fn(() => Promise.reject(new ApiFailure(404, "404 Not Found", null))),
  };
});

describe("App: workspaces and settings", () => {
  setUpApp();

  it("shows the backend version once the app info command resolves", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();

    expect(screen.getByRole("heading", { name: "Toodo" })).toBeInTheDocument();
    expect(await screen.findByText("v1.2.3")).toBeInTheDocument();
    expect(await screen.findByText("No workspaces yet.")).toBeInTheDocument();
  });

  it("lists workspaces and the tasks of the selected one", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [
        task(1, 1, "Add storage", {
          status: "done",
          milestones: { ...task(1, 1, "").milestones, plannedAt: 1760000000, completedAt: 1760500000 },
        }),
        task(2, 1, "Add UI", { status: "planned", dependsOn: [1] }),
        task(3, 2, "Fix ssh"),
      ],
    });
    await renderWorkspace();

    const tasks = await taskList();
    // Done tasks are folded away until asked for.
    expect(within(tasks).queryByText("Add storage")).not.toBeInTheDocument();
    fireEvent.click(within(tasks).getByRole("button", { name: "Done 1" }));
    expect(within(tasks).getByText("Add storage")).toBeInTheDocument();
    // Its only prerequisite is done, so #2 can be started now.
    expect(within(row("Add UI")).getByText("Ready")).toBeInTheDocument();
    expect(within(tasks).queryByText("Fix ssh")).not.toBeInTheDocument();
    await openDetails("Add UI");
    const details = () => within(screen.getByRole("complementary", { name: "Task details" }));
    const dependencies = await waitFor(() => details().getByRole("group", { name: "Linked tasks of #2" }));
    expect(within(dependencies).getByRole("button", { name: "Open #1" })).toBeInTheDocument();
    expect(details().queryByLabelText("Timeline of #2")).not.toBeInTheDocument();
    await openDetails("Add storage");
    const timeline = await waitFor(() => details().getByLabelText("Timeline of #1"));
    expect(timeline).toHaveTextContent(`Planned${formatWhen(1760000000)}`);
    expect(timeline).toHaveTextContent(`Completed${formatWhen(1760500000)}`);
    expect(within(timeline).getByText(formatWhen(1760500000))).toHaveAttribute("title", formatFull(1760500000));
    expect(timeline).not.toHaveTextContent("Paused");

    fireEvent.click(screen.getByRole("button", { name: /^herdr/ }));
    expect(await screen.findByText("Fix ssh")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "herdr" })).toBeInTheDocument();
    expect(screen.queryByText("Add storage")).not.toBeInTheDocument();
  });

  it("removes a workspace from the list only after confirming", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({
      status: "ok",
      data: [task(1, 1, "Add storage"), task(3, 2, "Fix ssh")],
    });
    mocked.deleteWorkspace
      .mockResolvedValueOnce({ status: "error", error: { kind: "internal", code: "internal", message: "database is locked" } })
      .mockResolvedValueOnce({ status: "ok", data: null });
    await renderWorkspace();

    expect(await screen.findByText("Add storage")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "More for toodo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove toodo" }));
    expect(mocked.deleteWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("button", { name: "Confirm remove toodo" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "More for toodo" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove toodo" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm remove toodo" }));
    expect(await findAlert()).toHaveTextContent("database is locked");
    expect(screen.getByRole("region", { name: "Machines" })).toHaveTextContent("toodo");

    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [herdr] });
    fireEvent.click(screen.getByRole("button", { name: "Confirm remove toodo" }));

    expect(await screen.findByText("Fix ssh")).toBeInTheDocument();
    expect(mocked.deleteWorkspace).toHaveBeenLastCalledWith(1);
    expect(within(screen.getByRole("region", { name: "Machines" })).queryByRole("button", { name: /^toodo/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "herdr" })).toBeInTheDocument();
  });

  it("says in the main view that the workspaces load, then why they did not, and asks again only on Retry", async () => {
    let fail!: () => void;
    mocked.listWorkspaces.mockReturnValueOnce(
      new Promise((resolve) => {
        fail = () => resolve({ status: "error", error: { kind: "internal", code: "internal", message: "database is locked" } });
      }),
    );
    renderApp();
    const main = screen.getByRole("main");
    expect(await within(main).findByRole("status")).toHaveTextContent("Loading workspaces...");

    // A phone's sidebar is a closed drawer, so the main view explains the failure too.
    await act(async () => fail());
    expect(await within(main).findByRole("alert")).toHaveTextContent("database is locked");
    expect(mocked.listWorkspaces).toHaveBeenCalledTimes(1);

    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    fireEvent.click(within(main).getByRole("button", { name: "Retry now" }));
    expect(await within(main).findByText("Create a workspace to start planning tasks.")).toBeInTheDocument();
  });

  it("shows a workspace an agent added once the app hears of it", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    renderApp();
    await screen.findByRole("button", { name: /^toodo/ });
    await waitFor(() => expect(mockedEvents.workspacesChanged.listen).toHaveBeenCalled());

    mocked.listWorkspaces.mockResolvedValue({
      status: "ok",
      data: [toodo, { ...toodo, id: 2, name: "site" }],
    });
    const [[onWorkspacesChanged]] = mockedEvents.workspacesChanged.listen.mock.calls;
    act(() => {
      onWorkspacesChanged({ event: "workspaces-changed", id: 3, payload: null });
    });

    expect(await screen.findByRole("button", { name: /^site/ })).toBeInTheDocument();
  });

  it("shows a guideline an agent added to the open workspace once the app hears of it", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    await renderWorkspace();
    const guidelines = await screen.findByRole("region", { name: "Guidelines" });
    expect(await within(guidelines).findByText(/agents read them/)).toBeInTheDocument();
    await waitFor(() => expect(mockedEvents.guidelinesChanged.listen).toHaveBeenCalled());

    mocked.listEffectiveGuidelines.mockResolvedValue({
      status: "ok",
      data: [{ id: 1, workspaceId: 1, kind: "rule", effect: "unrated", body: "Write English.", createdAt: 1700000000, updatedAt: 1700000000 }],
    });
    const [[onGuidelinesChanged]] = mockedEvents.guidelinesChanged.listen.mock.calls;
    act(() => {
      onGuidelinesChanged({ event: "guidelines-changed", id: 4, payload: { workspaceId: 1 } });
    });

    expect(await within(guidelines).findByRole("button", { name: "Guidelines 1 rule" })).toBeInTheDocument();
    expect(mocked.listEffectiveGuidelines).toHaveBeenLastCalledWith(1);
  });

  it("shows a global guideline changed elsewhere in the open workspace and in Settings once the app hears of it", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    await renderWorkspace();
    const guidelines = await screen.findByRole("region", { name: "Guidelines" });
    expect(await within(guidelines).findByText(/agents read them/)).toBeInTheDocument();
    await waitFor(() => expect(mockedEvents.guidelinesChanged.listen).toHaveBeenCalled());

    // With none of its own, the workspace lists the global guidelines alone, as Settings do.
    mocked.listEffectiveGuidelines.mockResolvedValue({
      status: "ok",
      data: [{ id: 2, workspaceId: null, kind: "rule", effect: "unrated", body: "Write English.", createdAt: 1700000000, updatedAt: 1700000000 }],
    });
    const [[onGuidelinesChanged]] = mockedEvents.guidelinesChanged.listen.mock.calls;
    act(() => {
      onGuidelinesChanged({ event: "guidelines-changed", id: 5, payload: { workspaceId: null } });
    });

    fireEvent.click(await within(guidelines).findByRole("button", { name: "Guidelines 1 rule" }));
    expect(within(guidelines).getByRole("listitem", { name: "Global rule 1" })).toHaveTextContent("Write English.");
    const dialog = await openSettings("AI guidelines");
    const global = within(dialog).getByRole("region", { name: "AI guidelines" });
    expect(await within(global).findByRole("listitem", { name: "Rule 1" })).toHaveTextContent("Write English.");
  });

  it("adds a global guideline in Settings and shows it read-only in every workspace", async () => {
    const rule: Guideline = { id: 3, workspaceId: null, kind: "rule", effect: "unrated", body: "Write English.", createdAt: 1700000000, updatedAt: 1700000000 };
    let global: Guideline[] = [];
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [toodo, herdr] });
    mocked.listTasks.mockResolvedValue({ status: "ok", data: [] });
    // An agent has reached the MCP server, so Settings list the AI guidelines before any exists.
    mocked.mcpServerInfo.mockResolvedValue({
      url: "http://127.0.0.1:47615/mcp",
      token: "secret",
      error: null,
      instance: "0123456789ab",
      lastRejection: null,
      lastAgentAt: 1700000000,
    });
    // Neither workspace has guidelines of its own, so each lists the global ones alone.
    mocked.listEffectiveGuidelines.mockImplementation(async () => ({ status: "ok", data: global }));
    mocked.addGlobalGuideline.mockImplementation(async () => {
      global = [rule];
      return { status: "ok", data: rule };
    });
    await renderWorkspace();
    const guidelines = await screen.findByRole("region", { name: "Guidelines" });
    expect(await within(guidelines).findByText(/agents read them/)).toBeInTheDocument();

    const dialog = await openSettings("AI guidelines");
    const panel = within(dialog).getByRole("region", { name: "AI guidelines" });
    expect(within(panel).getByText("No AI guidelines yet.")).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Add guideline" }));
    const form = within(panel).getByRole("form", { name: "Add guideline" });
    fireEvent.change(within(form).getByRole("textbox", { name: "Guideline" }), { target: { value: "Write English." } });
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));

    expect(await within(panel).findByRole("listitem", { name: "Rule 1" })).toHaveTextContent("Write English.");
    expect(mocked.addGlobalGuideline).toHaveBeenCalledWith({ kind: "rule", body: "Write English." });
    expect(mocked.addGuideline).not.toHaveBeenCalled();
    // Closing Settings takes their history entry back off; a move to another workspace before that
    // back lands would push over it and cancel it.
    await act(async () => {
      const closed = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
      fireEvent.keyDown(document, { key: "Escape" });
      await closed;
    });

    fireEvent.click(await within(guidelines).findByRole("button", { name: "Guidelines 1 rule" }));
    expect(within(guidelines).getByRole("listitem", { name: "Global rule 1" })).toHaveTextContent("Write English.");
    expect(within(guidelines).queryByRole("button", { name: /rule 1$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^herdr/ }));
    expect(await screen.findByRole("heading", { name: "herdr" })).toBeInTheDocument();
    const other = screen.getByRole("region", { name: "Guidelines" });
    fireEvent.click(await within(other).findByRole("button", { name: "Guidelines 1 rule" }));
    expect(within(other).getByRole("listitem", { name: "Global rule 1" })).toHaveTextContent("Write English.");
    expect(mocked.listEffectiveGuidelines).toHaveBeenLastCalledWith(2);
  });

  it("lists the AI guidelines in Settings only once an agent is connected", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    // Without Dori, an agent that reached the MCP server, or a global guideline, nothing reads them.
    await waitFor(() => expect(mocked.mcpServerInfo).toHaveBeenCalled());
    await waitFor(() => expect(mocked.listEffectiveGuidelines).toHaveBeenCalledWith(null));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Open chat/ })).not.toBeInTheDocument());
    await showSettings();
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Advanced", expanded: false }));
    expect(within(dialog).getByRole("tab", { name: "External AI connections" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("tab", { name: "AI guidelines" })).not.toBeInTheDocument();

    mocked.mcpServerInfo.mockResolvedValue({
      url: "http://127.0.0.1:47615/mcp",
      token: "secret",
      error: null,
      instance: "0123456789ab",
      lastRejection: null,
      lastAgentAt: 1700000000,
    });
    // Coming back to the page refetches the server info, which now reports an agent.
    act(() => void window.dispatchEvent(new Event("visibilitychange")));
    expect(await within(dialog).findByRole("tab", { name: "AI guidelines" })).toBeInTheDocument();
  });

  it("copies the MCP config for agents", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    await openSettings("External AI connections");

    const panel = await screen.findByRole("region", { name: "Coding agents" });
    fireEvent.click(await within(panel).findByText("Show details"));
    expect(await within(panel).findByLabelText("MCP server URL")).toHaveTextContent("http://127.0.0.1:47615/mcp");
    fireEvent.click(within(panel).getByRole("button", { name: "Copy connection settings" }));
    expect(await within(panel).findByText("Copied the connection settings.")).toBeInTheDocument();
    expect(JSON.parse(writeText.mock.calls[0][0] as string)).toEqual({
      mcpServers: {
        toodo: {
          type: "http",
          url: "http://127.0.0.1:47615/mcp",
          headers: { Authorization: "Bearer secret" },
        },
      },
    });
  });

  it("shows no loopback MCP URL when the page is not opened on the server's host", async () => {
    vi.stubGlobal("location", { ...window.location, hostname: "toodo.example.com" });
    onTestFinished(() => void vi.unstubAllGlobals());
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    await openSettings("External AI connections");

    const panel = await screen.findByRole("region", { name: "Coding agents" });
    expect(await within(panel).findByRole("button", { name: "Copy Claude Code command" })).toBeInTheDocument();
    expect(within(panel).queryByLabelText("MCP server URL")).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Copy connection settings" })).not.toBeInTheDocument();
    expect(within(panel).getByText(/works only on the server's computer/)).toBeInTheDocument();
  });

  it("copies the Claude Code and Codex commands", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    await openSettings("External AI connections");

    const panel = await screen.findByRole("region", { name: "Coding agents" });
    fireEvent.click(await within(panel).findByRole("button", { name: "Copy Claude Code command" }));
    expect(await within(panel).findByText(/Copied the Claude Code command/)).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith(
      'claude mcp add --scope user --transport http toodo http://127.0.0.1:47615/mcp --header "Authorization: Bearer secret"',
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Copy Codex command" }));
    expect(await within(panel).findByText(/Copied the Codex commands/)).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith(
      "codex mcp add toodo --url http://127.0.0.1:47615/mcp --bearer-token-env-var TOODO_MCP_TOKEN\nexport TOODO_MCP_TOKEN=secret",
    );
  });

  it("tests the MCP connection with the token shown and shows the last rejected agent request", async () => {
    mocked.mcpServerInfo.mockResolvedValue({
      url: "http://127.0.0.1:47615/mcp",
      token: "secret",
      error: null,
      instance: "0123456789ab",
      lastRejection: { reason: "wrong_token", at: Math.floor(Date.now() / 1000) - 120, count: 3 },
      lastAgentAt: null,
    });
    const fetch = vi.fn(async (_path: string, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("Authorization");
      if (authorization !== "Bearer secret") return new Response("Toodo MCP: this server does not accept the token.", { status: 401 });
      const body = { jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "toodo", title: "Toodo (server instance 0123456789ab)" } } };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    vi.stubGlobal("fetch", fetch);
    onTestFinished(() => void vi.unstubAllGlobals());
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    const dialog = await openSettings("External AI connections");

    const panel = await screen.findByRole("region", { name: "Coding agents" });
    expect(await within(panel).findByLabelText("Last rejected agent request")).toHaveTextContent(
      "Last rejected agent request 2 min. ago: a token this server does not accept (old, mistyped, or another server's) (3 since the server started).",
    );
    expect(within(panel).getByRole("button", { name: "Copy MCP token for agents" })).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Test connection" }));
    expect(await within(panel).findByRole("status", { name: "Connection test" })).toHaveTextContent(
      "Connected: instance 0123456789ab accepts this token.",
    );
    // Which instance agents reach sits with the version, under General.
    fireEvent.click(within(dialog).getByRole("tab", { name: "General" }));
    expect(within(screen.getByRole("region", { name: "General" })).getByLabelText("Server instance")).toHaveTextContent("0123456789ab");
    const [path, init] = fetch.mock.calls[0];
    expect(path).toBe("/mcp");
    expect(JSON.parse(init?.body as string)).toMatchObject({ method: "initialize" });
  });

  it("shows why the MCP server is not running", async () => {
    mocked.mcpServerInfo.mockResolvedValue({
      url: "http://127.0.0.1:47615/mcp",
      token: "secret",
      error: "could not listen on port 47615: address in use",
      instance: "0123456789ab",
      lastRejection: null,
      lastAgentAt: null,
    });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    await openSettings("External AI connections");

    const panel = await screen.findByRole("region", { name: "Coding agents" });
    expect(await within(panel).findByRole("alert")).toHaveTextContent("address in use");
    expect(within(panel).queryByRole("button", { name: "Copy connection settings" })).not.toBeInTheDocument();
  });

  it("flags a failed automatic backup on the account button and the Backup & restore tab", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    mocked.getBackupStatus.mockResolvedValue({ lastFailure: { at: 1_791_970_205, message: "file error: disk full" } });
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: /^Account.*Backup failed$/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByRole("tab", { name: /^Backup & restore.*Backup failed/ })).toBeInTheDocument();
  });

  it("opens how to turn Dori on from Add machine on a server without Dori", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    // The chat's button leaves once the server answers that it runs without Dori.
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Open chat/ })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Add machine" }));
    expect(await screen.findByRole("tab", { name: "Advanced", selected: true })).toBeInTheDocument();
    expect(screen.getByText("Turn on Dori").closest("details")).not.toHaveAttribute("open");
    expect(screen.queryByRole("tab", { name: "Set up Dori" })).not.toBeInTheDocument();
  });

  it("keeps the chat open while the settings are open, and Escape in them closes only them", async () => {
    // The chat only stays mounted on a server with Dori, so this test needs one.
    vi.mocked(fetchDoriConfig).mockResolvedValue({ path: "/home/a/.dori/config.json", present: true, error: null, entries: [] });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: /^Open chat/ }));
    const chat = await screen.findByRole("dialog", { name: "Chat" });

    await showSettings();
    const general = within(screen.getByRole("dialog", { name: "Settings" })).getByRole("tab", { name: "General" });
    expect(chat).toBeInTheDocument();
    expect(chat).toHaveAttribute("data-state", "open");

    fireEvent.keyDown(general, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Chat" })).toHaveAttribute("data-state", "open");
  });

  it("groups the settings in a dialog that Escape and a click beside it close", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    const account = await screen.findByRole("button", { name: /^Account/ });
    expect(screen.queryByRole("region", { name: "Backup & restore" })).not.toBeInTheDocument();

    await showSettings();
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const general = within(dialog).getByRole("tab", { name: "General" });
    expect(general).toHaveAttribute("aria-selected", "true");
    expect(general).toHaveFocus();
    // General holds the theme and, under Language, the app language itself, with no pointer to the account menu.
    const region = within(dialog).getByRole("region", { name: "General" });
    expect(within(region).getByRole("group", { name: "Theme" })).toBeInTheDocument();
    expect(within(region).getByRole("combobox", { name: /App language/i })).toBeInTheDocument();
    const languages = within(region).getByRole("group", { name: "Language" });
    expect(within(languages).getByRole("combobox", { name: /App language/i })).toBeInTheDocument();
    expect(within(region).queryByText(/account menu/i)).toBeNull();
    expect(within(dialog).getByRole("tab", { name: "Backup & restore" })).toBeInTheDocument();

    fireEvent.keyDown(general, { key: "ArrowDown" });
    const notifications = within(dialog).getByRole("tab", { name: /^Notifications/ });
    expect(notifications).toHaveAttribute("aria-selected", "true");
    expect(notifications).toHaveFocus();
    expect(within(dialog).getByRole("region", { name: "Notifications" })).toBeVisible();
    expect(within(dialog).queryByRole("region", { name: "General" })).not.toBeInTheDocument();

    // Advanced is the last section once its group is opened; End reaches it.
    fireEvent.click(within(dialog).getByRole("button", { name: "Advanced" }));
    fireEvent.keyDown(notifications, { key: "End" });
    const advanced = within(dialog).getByRole("tab", { name: "Advanced" });
    expect(advanced).toHaveAttribute("aria-selected", "true");
    expect(advanced).toHaveFocus();

    fireEvent.keyDown(advanced, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    expect(account).toHaveFocus();

    await showSettings();
    fireEvent.click(document.querySelector("[aria-hidden].bg-black\\/40")!);
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("shows a newer version of the server in the general settings", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    mocked.checkUpdate.mockResolvedValue({ current: "1.2.3", channel: "latest", latest: "1.3.0", newer: true, error: null });
    renderApp();
    await showSettings();
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    const general = within(dialog).getByRole("region", { name: "General" });
    // Buttons carry live regions of their own, so the update notice is the status with text.
    await waitFor(() =>
      expect(within(general).getAllByRole("status").filter((status) => status.textContent !== "")).toEqual([
        expect.objectContaining({ textContent: "Toodo v1.3.0 is available (latest channel)" }),
      ]),
    );
    // The command waits folded away, with a button that copies it.
    const command = within(general).getByText("Show command").closest("details")!;
    expect(command).not.toHaveAttribute("open");
    expect(within(command).getByText("toodo update")).toBeInTheDocument();
    fireEvent.click(within(command).getByRole("button", { name: "Copy" }));
    expect(await within(command).findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("toodo update");
    // The version and its update are in General alone.
    expect(within(dialog).queryByRole("tab", { name: "About" })).toBeNull();
  });
});
