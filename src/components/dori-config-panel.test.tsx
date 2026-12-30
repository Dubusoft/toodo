import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DoriConfigPanel, useDoriConnected } from "@/components/dori-config-panel";
import type { DoriConfigEntry, DoriConfigView } from "@/lib/dori-config";
import { doriConfigKey } from "@/lib/queries/keys";
import { fetchDoriConfig, fetchDoriModels, saveDoriConfig } from "@/web/dori-config";
import { ApiFailure } from "@/web/session";

vi.mock("@/web/dori-config", () => ({ fetchDoriConfig: vi.fn(), fetchDoriModels: vi.fn(), saveDoriConfig: vi.fn() }));
vi.mock("@/lib/bindings", () => ({ commands: { getAppLanguage: vi.fn(), setAppLanguage: vi.fn() } }));

const fetched = vi.mocked(fetchDoriConfig);
const listed = vi.mocked(fetchDoriModels);
const saved = vi.mocked(saveDoriConfig);

const entry = (key: string, value: string, over: Partial<DoriConfigEntry> = {}): DoriConfigEntry => ({
  key, kind: "string", describe: `${key} help`, values: null, required: false, value, access: "edit", restart: false, ...over,
});

const ENTRIES = [
  entry("ownerLanguage", "Korean"),
  entry("defaultModel", "a/b", { required: true }),
  entry("leadModel", ""),
  entry("leadThinking", ""),
  entry("agentCommand", "omo,{prompt}", { kind: "list", access: "readOnly" }),
  entry("laneRules", "Keep PRs small", { kind: "list" }),
  entry("secretCommands", "deploy", { kind: "json", access: "masked" }),
  entry("review", "", { kind: "json", restart: true }),
  // Left out of the panel, whose lists the tests give in full.
  entry("autoReport", "all", { kind: "enum", values: ["off", "autopilot", "all"] }),
  entry("unknownKey", "", { kind: "json" }),
];

const view = (values: Record<string, string> = {}, entries = ENTRIES): DoriConfigView => ({
  path: "/home/a/.dori/config.json",
  present: true,
  error: null,
  entries: entries.map((e) => ({ ...e, value: values[e.key] ?? e.value })),
});

function renderPanel(active = true) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DoriConfigPanel active={active} />
    </QueryClientProvider>,
  );
}

function openOptions(combobox: HTMLElement) {
  if (combobox.getAttribute("aria-expanded") !== "true") fireEvent.click(combobox);
  return document.getElementById(combobox.getAttribute("aria-controls")!)!;
}

function optionNames(combobox: HTMLElement) {
  const names = within(openOptions(combobox)).getAllByRole("option").map((option) => option.textContent);
  fireEvent.click(combobox);
  return names;
}

function chooseOption(combobox: HTMLElement, name: string) {
  fireEvent.click(within(openOptions(combobox)).getByRole("option", { name }));
}

function searchablePicker(scope: HTMLElement, label: string) {
  return within(scope).getByRole("button", { name: new RegExp(`^${label}`) });
}

beforeEach(() => {
  fetched.mockReset();
  saved.mockReset();
  listed.mockReset();
  listed.mockResolvedValue({ models: ["x/one", "x/two"], error: null });
});

describe("DoriConfigPanel", () => {
  it("asks the server only while shown", () => {
    renderPanel(false);
    expect(fetched).not.toHaveBeenCalled();
    expect(listed).not.toHaveBeenCalled();
  });

  it("leaves the language to the account menu", async () => {
    fetched.mockResolvedValue(view());
    renderPanel();
    await screen.findByRole("listitem", { name: "Default model" });
    expect(screen.queryByRole("combobox", { name: /language/i })).toBeNull();
    // Settings > General shows the Agent language, so the panel leaves out its key, which it would list by name.
    expect(screen.queryByRole("listitem", { name: "ownerLanguage" })).toBeNull();
  });

  it("shows each key by its label in headed groups, with its name beside it", async () => {
    fetched.mockResolvedValue(view());
    renderPanel();
    const headings = await screen.findAllByRole("heading", { level: 5 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["Models", "Lanes", "GitHub & review", "Advanced (JSON)"]);
    const rows = (group: string) =>
      within(screen.getByRole("list", { name: group })).getAllByRole("listitem").map((row) => row.getAttribute("aria-label"));
    expect(rows("Models")).toEqual(["Default model", "Lead model", "Lead thinking effort"]);
    expect(rows("Lanes")).toEqual(["Lane rules"]);
    expect(rows("GitHub & review")).toEqual(["Pull request review"]);
    expect(rows("Advanced (JSON)")).toEqual(["unknownKey"]);

    const rules = screen.getByRole("listitem", { name: "Lane rules" });
    expect(within(rules).getByRole("textbox", { name: "Lane rules" })).toHaveValue("Keep PRs small");
    expect(rules).toHaveAttribute("title", "laneRules");
    expect(within(rules).queryByText("laneRules")).toBeNull();
    expect(within(rules).getByText("Your rules that every new lane is given, one per item. Comma separated, or a JSON array.")).toBeInTheDocument();
    expect(within(screen.getByRole("listitem", { name: "unknownKey" })).getByText("unknownKey help. JSON.")).toBeInTheDocument();
  });

  it("picks a model from those omo can run, keeping a saved one it does not list", async () => {
    fetched.mockResolvedValue(view({ leadModel: "x/one" }));
    saved.mockResolvedValue({ view: view({ leadModel: "x/one" }), restart: false });
    renderPanel();
    const models = await screen.findByRole("list", { name: "Models" });
    const defaultModel = searchablePicker(models, "Default model");
    expect(defaultModel).toHaveTextContent("a/b");
    openOptions(defaultModel);
    fireEvent.click(await screen.findByRole("option", { name: "x/two" }));
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ key: "defaultModel", value: "x/two" }));
    expect(await within(models).findByText("Saved. The agent applies it now, without a restart.")).toBeInTheDocument();
    expect(optionNames(defaultModel)).toEqual(["x/one", "x/two", "a/b"]);

    const leadModel = searchablePicker(models, "Lead model");
    expect(optionNames(leadModel)).toEqual(["Same as default model", "x/one", "x/two"]);
    chooseOption(leadModel, "Same as default model");
    await waitFor(() => expect(saved).toHaveBeenLastCalledWith({ key: "leadModel", value: "" }));
  });

  it("shows an unset default model as the built-in default, with no choice to unset it", async () => {
    fetched.mockResolvedValue(view({ defaultModel: "" }));
    renderPanel();
    const defaultModel = searchablePicker(await screen.findByRole("listitem", { name: "Default model" }), "Default model");
    expect(defaultModel).toHaveTextContent("Built-in default");
    openOptions(defaultModel);
    await screen.findByRole("option", { name: "x/two" });
    expect(optionNames(defaultModel)).toEqual(["x/one", "x/two"]);
  });

  it("offers the saved models while the list loads, never blocking a pick", async () => {
    fetched.mockResolvedValue(view({ leadModel: "x/one" }));
    listed.mockReturnValue(new Promise(() => {}));
    saved.mockResolvedValue({ view: view(), restart: false });
    renderPanel();
    const row = await screen.findByRole("listitem", { name: "Default model" });
    expect(await within(row).findByText("Loading the models omo can run...")).toBeInTheDocument();
    expect(searchablePicker(row, "Default model")).toHaveTextContent("a/b");
    const leadModel = searchablePicker(screen.getByRole("list", { name: "Models" }), "Lead model");
    expect(optionNames(leadModel)).toEqual(["Same as default model", "x/one"]);
    chooseOption(leadModel, "Same as default model");
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ key: "leadModel", value: "" }));
  });

  it("says why the model list may be incomplete and still offers the saved model", async () => {
    fetched.mockResolvedValue(view());
    listed.mockResolvedValue({ models: ["x/one"], error: "openai has no credentials" });
    renderPanel();
    const row = await screen.findByRole("listitem", { name: "Default model" });
    expect(await within(row).findByText("The model list may be incomplete: openai has no credentials")).toBeInTheDocument();
    expect(optionNames(searchablePicker(row, "Default model"))).toEqual(["x/one", "a/b"]);
  });

  it("keeps the saved model when the list cannot be read", async () => {
    fetched.mockResolvedValue(view());
    listed.mockRejectedValue(new Error("omo is not installed"));
    renderPanel();
    const row = await screen.findByRole("listitem", { name: "Default model" });
    expect(await within(row).findByText("The model list may be incomplete: omo is not installed")).toBeInTheDocument();
    const defaultModel = searchablePicker(row, "Default model");
    expect(defaultModel).toHaveTextContent("a/b");
    expect(optionNames(defaultModel)).toEqual(["a/b"]);
  });

  it("picks the lead's thinking effort, unset meaning the agent command's level", async () => {
    fetched.mockResolvedValue(view());
    saved.mockResolvedValue({ view: view({ leadThinking: "high" }), restart: true });
    renderPanel();
    const effort = await screen.findByRole("combobox", { name: "Lead thinking effort" });
    expect(effort).toHaveTextContent("Use the agent command's level");
    expect(optionNames(effort)).toEqual(["Use the agent command's level", "Off", "Minimal", "Low", "Medium", "High", "Extra high", "Max"]);
    chooseOption(effort, "High");
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ key: "leadThinking", value: "high" }));
    expect(await screen.findByText("Saved. The agent applies it after its next restart.")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Lead thinking effort" })).toHaveTextContent("High");
  });

  it("picks an enum or an on/off key from its values, an optional one also back to unset", async () => {
    const entries = [entry("mode", "", { kind: "enum", values: ["fast", "safe"] }), entry("verbose", "true", { kind: "bool", required: true })];
    fetched.mockResolvedValue(view({}, entries));
    saved.mockResolvedValue({ view: view({}, entries), restart: false });
    renderPanel();
    const mode = await screen.findByRole("combobox", { name: "mode" });
    expect(optionNames(mode)).toEqual(["Not set (built-in default)", "fast", "safe"]);
    chooseOption(mode, "safe");
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ key: "mode", value: "safe" }));
    const verbose = screen.getByRole("combobox", { name: "verbose" });
    expect(verbose).toHaveTextContent("On");
    expect(optionNames(verbose)).toEqual(["On", "Off"]);
    chooseOption(verbose, "Off");
    await waitFor(() => expect(saved).toHaveBeenLastCalledWith({ key: "verbose", value: "false" }));
  });

  it("saves an edited key and shows the server's reason when it refuses one", async () => {
    fetched.mockResolvedValue(view());
    saved.mockRejectedValueOnce(new Error("laneRules must be a comma separated list or a JSON array"));
    saved.mockResolvedValueOnce({ view: view({ laneRules: "Ship small" }), restart: false });
    renderPanel();
    const row = await screen.findByRole("listitem", { name: "Lane rules" });
    fireEvent.change(within(row).getByRole("textbox", { name: "Lane rules" }), { target: { value: "[" } });
    fireEvent.click(within(row).getByRole("button", { name: "Save Lane rules" }));
    expect(await within(row).findByText("laneRules must be a comma separated list or a JSON array")).toBeInTheDocument();
    fireEvent.change(within(row).getByRole("textbox", { name: "Lane rules" }), { target: { value: "Ship small" } });
    fireEvent.click(within(row).getByRole("button", { name: "Save Lane rules" }));
    await waitFor(() => expect(saved).toHaveBeenLastCalledWith({ key: "laneRules", value: "Ship small" }));
    const updated = await screen.findByRole("listitem", { name: "Lane rules" });
    expect(within(updated).getByRole("textbox", { name: "Lane rules" })).toHaveValue("Ship small");
  });

  it("folds the host-only and hidden keys away, labelled and without a save, and marks keys that need a restart", async () => {
    fetched.mockResolvedValue(view());
    renderPanel();
    const hostOnly = await screen.findByRole("list", { name: "Changed only on the host (2)" });
    for (const label of ["Agent command", "Secret commands"]) {
      const row = within(hostOnly).getByRole("listitem", { name: label });
      const field = within(row).getByRole("textbox", { name: label });
      expect(field).toHaveAttribute("readonly");
      fireEvent.change(field, { target: { value: "changed" } });
      expect(within(row).queryByRole("button", { name: `Save ${label}` })).toBeNull();
    }
    expect(within(hostOnly).getByRole("listitem", { name: "Secret commands" })).toHaveTextContent("Hidden");
    expect(screen.getByRole("listitem", { name: "Pull request review" })).toHaveTextContent("Restart to apply");
  });
});

describe("useDoriConnected", () => {
  function renderConnected() {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useDoriConnected(), {
      wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
    });
    const failures = () => queryClient.getQueryState(doriConfigKey)?.fetchFailureCount ?? 0;
    return { result, failures };
  }

  it("is true once the host has a Dori config file and false while it has none", async () => {
    fetched.mockResolvedValue(view());
    const present = renderConnected().result;
    expect(present.current).toBeNull();
    await waitFor(() => expect(present.current).toBe(true));

    fetched.mockResolvedValue({ ...view(), present: false });
    const missing = renderConnected().result;
    await waitFor(() => expect(missing.current).toBe(false));
  });

  it("is false, without asking again, when the server answers that it runs without Dori", async () => {
    fetched.mockRejectedValue(new ApiFailure(404, "404 Not Found", null));
    const { result } = renderConnected();

    await waitFor(() => expect(result.current).toBe(false));
    expect(fetched).toHaveBeenCalledOnce();
  });

  it.each([
    ["a network failure", new TypeError("Failed to fetch")],
    ["a server error", new ApiFailure(503, "Service Unavailable", null)],
  ])("stays unknown after %s and asks again", async (_name, error) => {
    fetched.mockRejectedValue(error);
    const { result, failures } = renderConnected();

    await waitFor(() => expect(failures()).toBe(1));
    expect(result.current).toBeNull();
    fetched.mockResolvedValue(view());
    await waitFor(() => expect(result.current).toBe(true), { timeout: 3000 });
  });
});
