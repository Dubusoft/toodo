import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { MachinesPanel } from "@/components/machines-panel";
import type { MachineAccount, MachineGit, MachineJob, MachineRequest, MachineRow } from "@/lib/machines";
import type { SupervisorLane, SupervisorStatusSnapshot } from "@/lib/supervisor-status";

// Dori never reported unless a test sets a snapshot.
let snapshot: SupervisorStatusSnapshot | null = null;
vi.mock("@/web/supervisor-status", () => ({ useSupervisorStatus: () => ({ snapshot, error: null }) }));

const TOKEN_KEY = "toodo-server-token";

const host: MachineRow = {
  label: "local", name: null, state: "connected", version: "137aa4c", os: "linux", tools: { hc: "0.1.22", omo: null }, toolsError: null, git: { git: "2.47.1", gh: "2.63.0", ghAuth: true }, jobsUnavailable: null,
  accounts: null, config: true,
};
const mini: MachineRow = {
  label: "mac-mini", name: null, state: "connected", version: "1e37e35", os: "darwin", tools: null,
  toolsError: "the runner does not report tool versions yet; update it (dori update)", git: null, jobsUnavailable: null, accounts: null, config: false,
};
/** A connected runner on `os` with hc alone, and git and gh as `git` says. */
const runner = (label: string, os: string, git: MachineGit): MachineRow => ({ ...mini, label, os, tools: { hc: "0.1.22", omo: null }, toolsError: null, git });
const account = (id: string, name: string, authType: MachineAccount["authType"], more: Partial<MachineAccount> = {}): MachineAccount => ({
  id, name, authType, configured: false, source: null, envName: null, accounts: null, blocked: null, ...more,
});
const accounts: MachineAccount[] = [
  account("anthropic-subscription", "Anthropic Subscription (Claude Pro/Max)", "oauth", { configured: true, source: "stored", accounts: 2 }),
  account("chatgpt-subscription", "ChatGPT Subscription (Plus/Pro)", "oauth"),
  account("github-copilot", "GitHub Copilot", "oauth", { blocked: "device-code-hidden" }),
  account("anthropic-subscription", "Anthropic Subscription (Claude Pro/Max)", "api_key"),
  account("openrouter", "OpenRouter", "api_key", { configured: true, source: "environment", envName: "OPENROUTER_API_KEY", accounts: 1 }),
];
const claude = { id: "anthropic-subscription", name: "Anthropic Subscription (Claude Pro/Max)", authType: "oauth" } as const;
const login: MachineJob = {
  id: "job-1", kind: "login", tool: "omo", provider: claude, machine: "local", state: "running",
  command: "omo --mode rpc (sign in anthropic-subscription)", startedAt: 1, endedAt: null,
  log: "$ omo --mode rpc (sign in anthropic-subscription)\nSign-in page: https://claude.com/cai/oauth/authorize?code=true\n", exitCode: null,
  version: null,
  signIn: { url: "https://claude.com/cai/oauth/authorize?code=true", ask: "Paste the code Anthropic shows after you sign in:", options: null, secret: false },
  problem: null,
};

beforeAll(() => {
  // jsdom has no modal dialogs; Astryx Dialog opens its <dialog> with showModal.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

afterEach(() => {
  snapshot = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/**
 * The server: lists `machines` and `jobs`, with no remote access and no private addresses for Add a computer; a POST is
 * recorded and answered as done: a rename or a removal, else a started job. The job stream stays open and quiet.
 */
function serve(machines: readonly MachineRow[], jobs: readonly MachineJob[] = []) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const posted: MachineRequest[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    if (path === "/api/machines/jobs") return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    if (path === "/api/remote") return new Response("Not Found", { status: 404 });
    if (path === "/api/machines/addresses") return Response.json({ ok: true, addresses: [] });
    expect(path).toBe("/api/machines");
    if (init?.method !== "POST") return Response.json({ ok: true, machines, jobs });
    const request = JSON.parse(String(init.body)) as MachineRequest;
    posted.push(request);
    if (request.op === "rename") return Response.json({ ok: true, name: request.name });
    if (request.op === "revoke") return Response.json({ ok: true, revoked: request.machine });
    return Response.json({ ok: true, job: { ...login, id: "job-2", kind: "install", tool: "hc", provider: null, command: "hc update", signIn: null } });
  }));
  return posted;
}

function renderPanel({ setup = false } = {}) {
  localStorage.setItem("toodo-locale", "en");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <MachinesPanel setup={setup} active />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

/** A lane of task `task` on `machine`, in `status`. */
const lane = (key: string, task: number, machine: string, status: SupervisorLane["status"]): SupervisorLane => ({
  key, status, task, machine, model: null, ageMin: 1, progress: null, screen: null,
});

describe("MachinesPanel", () => {
  it("opens Add a computer from its Add machine button", async () => {
    serve([host]);
    renderPanel();

    await screen.findByRole("listitem", { name: "Machine This server" });
    fireEvent.click(screen.getByRole("button", { name: "Add machine" }));
    expect(await screen.findByRole("dialog", { name: "Add a computer" })).toBeInTheDocument();
  });

  it("shows each machine's state and last reading, and renames a machine from its card", async () => {
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [],
      machines: [
        { label: "local", state: "connected", version: null, sample: null },
        { label: "mac-mini", state: "stale", version: null, sample: { level: "ok", os: "darwin", load1: 0.42, memFreePct: 63, diskFreeGb: 120.4, ageSec: 5 } },
      ],
    };
    const posted = serve([host, mini]);
    renderPanel();

    const card = await screen.findByRole("listitem", { name: "Machine mac-mini" });
    expect(within(card).getByText("load 0.4").closest("p")).toHaveTextContent("Slow to answer · darwin · load 0.4 · 63% memory free · 120 GB disk free");
    expect(within(screen.getByRole("listitem", { name: "Machine This server" })).getByText("No reading yet")).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "More for mac-mini" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename machine mac-mini" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename mac-mini" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: " Studio " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "rename", machine: "mac-mini", name: "Studio" }]));
  });

  it("removes an added machine once confirmed, refuses while a lane runs there, and never offers to remove the server", async () => {
    const studio: MachineRow = { ...mini, label: "studio" };
    snapshot = {
      at: Date.now(),
      status: [],
      quota: null,
      lanes: [lane("a", 10, "studio", "working"), lane("b", 11, "mac-mini", "closed")],
      machines: [
        { label: "local", state: "connected", version: null, sample: null },
        { label: "mac-mini", state: "connected", version: null, sample: null },
        { label: "studio", state: "connected", version: null, sample: null },
      ],
    };
    const posted = serve([host, mini, studio]);
    renderPanel();

    const server = await screen.findByRole("listitem", { name: "Machine This server" });
    fireEvent.click(within(server).getByRole("button", { name: "More for This server" }));
    expect(await screen.findByRole("menuitem", { name: "Rename machine This server" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Remove machine This server" })).not.toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    fireEvent.click(within(screen.getByRole("listitem", { name: "Machine studio" })).getByRole("button", { name: "More for studio" }));
    const refused = await screen.findByRole("menuitem", { name: "Remove machine studio" });
    expect(refused).toHaveTextContent("Remove machine: close its lane first");
    expect(refused).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(refused, { key: "Escape" });

    // A closed lane does not keep a machine.
    fireEvent.click(within(screen.getByRole("listitem", { name: "Machine mac-mini" })).getByRole("button", { name: "More for mac-mini" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove machine mac-mini" }));
    expect(posted).toEqual([]);
    const confirm = await screen.findByRole("alertdialog", { name: "Remove mac-mini?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove machine" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "revoke", machine: "mac-mini" }]));
  });

  it("lists the server host with its tools and each runner, and updates hc on the host only after the confirm step", async () => {
    const posted = serve([host, mini]);
    renderPanel();

    const server = await screen.findByRole("listitem", { name: "Machine This server" });
    expect(within(server).getByText("hc 0.1.22")).toBeInTheDocument();
    expect(within(server).getByText("omo not installed")).toBeInTheDocument();
    expect(within(server).getByText("linux · runner 137aa4c")).toBeInTheDocument();
    expect(within(server).queryByText("Provider accounts in omo")).not.toBeInTheDocument();
    const runner = screen.getByRole("listitem", { name: "Machine mac-mini" });
    expect(within(runner).getByText(/the runner does not report tool versions yet/)).toBeInTheDocument();
    // A runner's settings are under Advanced, not on its card.
    expect(within(runner).queryByText("This runner's settings are changed on that machine, with dori runner setup.")).not.toBeInTheDocument();
    expect(within(runner).queryByRole("button", { name: "Update hc" })).not.toBeInTheDocument();

    fireEvent.click(within(server).getByRole("button", { name: "Update hc" }));
    expect(posted).toEqual([]);
    const confirm = within(server).getByRole("alertdialog", { name: "Update hc" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Run" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "install", machine: "local", tool: "hc" }]));
  });

  it("updates hc on a runner that runs tool jobs, and says why an outdated runner cannot", async () => {
    const studio: MachineRow = { ...mini, label: "studio", tools: { hc: "0.1.20", omo: "5.1.80" }, toolsError: null, jobsUnavailable: "runner-outdated" };
    const posted = serve([host, { ...mini, tools: { hc: "0.1.22", omo: "5.1.84" }, toolsError: null }, studio]);
    renderPanel();

    const outdated = await screen.findByRole("listitem", { name: "Machine studio" });
    expect(within(outdated).getByText(/needs a newer runner/)).toBeInTheDocument();
    expect(within(outdated).queryByRole("button", { name: "Update hc" })).not.toBeInTheDocument();
    const runner = screen.getByRole("listitem", { name: "Machine mac-mini" });
    expect(within(runner).getByText(/providers omo signs in here are unknown/)).toBeInTheDocument();
    fireEvent.click(within(runner).getByRole("button", { name: "Update hc" }));
    const confirm = within(runner).getByRole("alertdialog", { name: "Update hc" });
    expect(within(confirm).getByText(/Update hc on mac-mini to its newest release/)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Run" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "install", machine: "mac-mini", tool: "hc" }]));
  });

  it("says a stored sign-in must be made again when omo can no longer use it", async () => {
    const expired = account("anthropic-subscription", "Anthropic Subscription (Claude Pro/Max)", "oauth", {
      configured: true, source: "stored", accounts: 1, needsSignIn: ["default"],
    });
    serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts: [expired] }]);
    renderPanel();

    const row = await screen.findByRole("listitem", { name: "Anthropic Subscription (Claude Pro/Max) (Sign-in)" });
    expect(within(row).getByText("Sign in again")).toBeInTheDocument();
    expect(within(row).getByRole("alert")).toHaveTextContent("omo cannot use default: its sign-in expired");
    expect(within(row).getByRole("button", { name: "Sign in to Anthropic Subscription (Claude Pro/Max) again" })).toBeInTheDocument();
  });

  it("lists the providers omo reports with their sign-ins, says why one cannot be signed in here, and starts a sign-in or a key", async () => {
    const posted = serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }]);
    renderPanel();

    const signedIn = await screen.findByRole("list", { name: "Provider accounts on This server" });
    const claudeRow = within(signedIn).getByRole("listitem", { name: "Anthropic Subscription (Claude Pro/Max) (Sign-in)" });
    expect(within(claudeRow).getByText("Signed in (2 accounts)")).toBeInTheDocument();
    expect(within(claudeRow).getByRole("button", { name: "Sign in to Anthropic Subscription (Claude Pro/Max) again" })).toBeInTheDocument();
    const openrouter = within(signedIn).getByRole("listitem", { name: "OpenRouter (API key)" });
    expect(within(openrouter).getByText("Set by OPENROUTER_API_KEY")).toBeInTheDocument();

    const others = screen.getByRole("list", { name: "Other providers on This server" });
    expect(within(others).getAllByRole("listitem")).toHaveLength(3);
    const copilot = within(others).getByRole("listitem", { name: "GitHub Copilot (Sign-in)" });
    expect(within(copilot).getByText(/without the code to enter there/)).toBeInTheDocument();
    expect(within(copilot).queryByRole("button")).not.toBeInTheDocument();
    const claudeKey = within(others).getByRole("listitem", { name: "Anthropic Subscription (Claude Pro/Max) (API key)" });
    expect(within(claudeKey).getByText(/a key replaces this provider's sign-in/)).toBeInTheDocument();

    fireEvent.click(within(others).getByRole("button", { name: "Sign in to ChatGPT Subscription (Plus/Pro)" }));
    fireEvent.click(within(claudeKey).getByRole("button", { name: "Enter an API key for Anthropic Subscription (Claude Pro/Max)" }));
    await vi.waitFor(() => expect(posted).toEqual([
      { op: "login", machine: "local", provider: "chatgpt-subscription", authType: "oauth" },
      { op: "login", machine: "local", provider: "anthropic-subscription", authType: "api_key" },
    ]));
  });

  it("shows a running sign-in's page and sends the code pasted from it, with its log", async () => {
    const posted = serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }], [login]);
    renderPanel();

    const job = await screen.findByRole("listitem", { name: "Anthropic Subscription (Claude Pro/Max) sign-in" });
    expect(within(job).getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("href", "https://claude.com/cai/oauth/authorize?code=true");
    expect(within(job).getByLabelText("Log of Anthropic Subscription (Claude Pro/Max) sign-in")).toHaveTextContent("Sign-in page: https://claude.com/cai/oauth/authorize");
    expect(within(job).getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in to ChatGPT Subscription (Plus/Pro)" })).toHaveAttribute("aria-disabled", "true");
    const form = within(job).getByRole("form", { name: "Finish the sign-in" });
    expect(within(form).getByRole("button", { name: "Send" })).toHaveAttribute("aria-disabled", "true");
    const field = within(form).getByLabelText("Paste the code Anthropic shows after you sign in:");
    expect(field).toHaveAttribute("type", "text");
    fireEvent.change(field, { target: { value: "abc#def" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "login-answer", job: "job-1", value: "abc#def" }]));
  });

  it("offers omo's choices as buttons, and hides an API key as it is typed", async () => {
    const kimi = { id: "kimi-coding", name: "Kimi Code (subscription)", authType: "oauth" } as const;
    const choosing: MachineJob = {
      ...login, provider: kimi,
      signIn: { url: null, ask: "Which Kimi service hosts your account?", options: ["Mainland China (kimi.com)", "Outside mainland China (kimi.ai)"], secret: false },
    };
    const key: MachineJob = {
      ...login, id: "job-3", provider: { id: "openai", name: "OpenAI", authType: "api_key" },
      signIn: { url: null, ask: "API key for OpenAI", options: null, secret: true },
    };
    const posted = serve([host], [choosing, key]);
    renderPanel();

    const choice = await screen.findByRole("group", { name: "Which Kimi service hosts your account?" });
    expect(screen.queryByRole("link", { name: "Open the sign-in page" })).not.toBeInTheDocument();
    fireEvent.click(within(choice).getByRole("button", { name: "Outside mainland China (kimi.ai)" }));
    const keyJob = screen.getByRole("listitem", { name: "OpenAI sign-in" });
    const field = within(keyJob).getByLabelText("API key for OpenAI");
    expect(field).toHaveAttribute("type", "password");
    fireEvent.change(field, { target: { value: "sk-test" } });
    fireEvent.click(within(keyJob).getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(posted).toEqual([
      { op: "login-answer", job: "job-1", value: "Outside mainland China (kimi.ai)" },
      { op: "login-answer", job: "job-3", value: "sk-test" },
    ]));
  });

  it("shows git's and gh's versions and whether gh is signed in to GitHub, with gh auth login where it is not", async () => {
    serve([host, mini, runner("studio", "darwin", { git: "2.39.5", gh: "2.63.0", ghAuth: false })]);
    renderPanel();

    const server = await screen.findByRole("listitem", { name: "Machine This server" });
    expect(within(server).getByText("git 2.47.1")).toBeInTheDocument();
    expect(within(server).getByText("gh 2.63.0")).toBeInTheDocument();
    expect(within(server).getByText("Signed in to GitHub")).toBeInTheDocument();
    expect(within(server).queryByText("gh auth login")).not.toBeInTheDocument();
    const signedOut = screen.getByRole("listitem", { name: "Machine studio" });
    expect(within(signedOut).getByText("Not signed in to GitHub")).toBeInTheDocument();
    expect(within(signedOut).getByText("gh auth login").closest("p")).toHaveTextContent("studio");
    // A runner that does not report git and gh shows nothing for them.
    const outdated = screen.getByRole("listitem", { name: "Machine mac-mini" });
    expect(within(outdated).queryByText(/^(git|gh) /)).not.toBeInTheDocument();
    expect(within(outdated).queryByText(/GitHub/)).not.toBeInTheDocument();
  });

  it("says how to install git and gh on a machine that lacks them, for its OS", async () => {
    const none: MachineGit = { git: null, gh: null, ghAuth: null };
    serve([runner("air", "darwin", { git: "2.39.5", gh: null, ghAuth: null }), runner("box", "linux", none), runner("pc", "windows", none)]);
    renderPanel();

    const air = await screen.findByRole("listitem", { name: "Machine air" });
    expect(within(air).getByText("gh not installed")).toBeInTheDocument();
    expect(within(air).getByText("brew install gh").closest("p")).toHaveTextContent("air");
    expect(within(air).queryByText(/signed in to GitHub/i)).not.toBeInTheDocument();
    expect(within(air).queryByText("xcode-select --install")).not.toBeInTheDocument();
    const box = screen.getByRole("listitem", { name: "Machine box" });
    expect(within(box).getByText("git not installed")).toBeInTheDocument();
    expect(within(box).getByText("sudo apt install git")).toBeInTheDocument();
    expect(within(box).getByRole("link", { name: "the Linux install guide" }))
      .toHaveAttribute("href", "https://github.com/cli/cli/blob/trunk/docs/install_linux.md");
    const pc = screen.getByRole("listitem", { name: "Machine pc" });
    expect(within(pc).getByRole("link", { name: "git-scm.com/downloads" })).toHaveAttribute("href", "https://git-scm.com/downloads");
    expect(within(pc).getByRole("link", { name: "cli.github.com" })).toHaveAttribute("href", "https://cli.github.com");
  });

  it("names git and gh signed in to GitHub as prerequisites on the Set up Dori screen", () => {
    renderPanel({ setup: true });

    expect(screen.getByText("gh auth login").closest("p")).toHaveTextContent(/\bgit\b/);
    expect(screen.getByRole("link", { name: "cli.github.com" })).toHaveAttribute("href", "https://cli.github.com");
    expect(screen.getByText("dori doctor")).toBeInTheDocument();
  });
});
