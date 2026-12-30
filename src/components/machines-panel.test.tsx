import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { MachinesPanel } from "@/components/machines-panel";
import { MACHINE_JOB_EVENT, type MachineAccount, type MachineGit, type MachineJob, type MachineRequest, type MachineRow, type OmoCategoryModel, type OmoModelsView, type SignedInAccount } from "@/lib/machines";

const TOKEN_KEY = "toodo-server-token";

const host: MachineRow = {
  label: "local", name: null, state: "connected", version: "137aa4c", os: "linux", tools: { hc: "0.1.22", omo: null }, toolsError: null, git: { git: "2.47.1", gh: "2.63.0", ghAuth: true, pushAuth: true }, jobsUnavailable: null,
  accounts: null, config: true, omo: true,
};
const mini: MachineRow = {
  label: "mac-mini", name: null, state: "connected", version: "1e37e35", os: "darwin", tools: null,
  toolsError: "the runner does not report tool versions yet; update it (dori update)", git: null, jobsUnavailable: null, accounts: null, config: false, omo: false,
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
  id: "job-1", kind: "login", tool: "omo", provider: claude, account: null, machine: "local", state: "running",
  command: "omo --mode rpc (sign in anthropic-subscription)", startedAt: 1, endedAt: null,
  log: "$ omo --mode rpc (sign in anthropic-subscription)\nSign-in page: https://claude.com/cai/oauth/authorize?code=true\n", exitCode: null,
  version: null,
  signIn: { url: "https://claude.com/cai/oauth/authorize?code=true", ask: "Paste the code Anthropic shows after you sign in:", options: null, secret: false },
  problem: null,
};
const category = (name: string, more: Partial<OmoCategoryModel> = {}): OmoCategoryModel => ({
  category: name, model: null, reasoning: null, extraModels: 0, builtIn: true, ...more,
});
const omo: OmoModelsView = {
  machine: "local",
  where: "/home/owner/.omo/omo.jsonc",
  present: true,
  error: null,
  categories: [
    category("architect", { model: "anthropic/claude-opus-4-5", reasoning: "high" }),
    category("quick"),
    category("deep", { model: "openai/gpt-5.2", reasoning: "xhigh", extraModels: 2 }),
    category("docs", { model: "ollama/qwen3-coder", builtIn: false }),
  ],
  models: ["anthropic/claude-opus-4-5", "anthropic/claude-sonnet-4-5", "openai/gpt-5.2"],
  modelsError: "github-copilot: the auth check failed",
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** Sends a job's newer state on the job stream the panel follows. */
let sendJob: (job: MachineJob) => void;

/**
 * The server: lists `machines` and `jobs`, and answers the GET of `omo`'s machine with it; a POST is recorded and
 * answered with `started`, or with `omo` as a category model change leaves it. The job stream stays open for `sendJob`.
 */
function serve(
  machines: readonly MachineRow[],
  jobs: readonly MachineJob[] = [],
  omo?: OmoModelsView,
  started: MachineJob = { ...login, id: "job-2", kind: "install", tool: "hc", provider: null, command: "hc update", signIn: null },
) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const posted: MachineRequest[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    if (path === "/api/machines/jobs") {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          sendJob = (job) => controller.enqueue(new TextEncoder().encode(`event: ${MACHINE_JOB_EVENT}\ndata: ${JSON.stringify(job)}\n\n`));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    if (omo && path === `/api/machines/${omo.machine}/omo`) return Response.json({ ok: true, omo });
    expect(path).toBe("/api/machines");
    if (init?.method !== "POST") return Response.json({ ok: true, machines, jobs });
    const request = JSON.parse(String(init.body)) as MachineRequest;
    posted.push(request);
    if (omo && request.op === "omo-model-set") {
      const { category: name, model, reasoning } = request;
      const set = (entry: OmoCategoryModel) =>
        entry.category === name ? { ...entry, model: model || null, reasoning: reasoning || null, extraModels: 0 } : entry;
      return Response.json({ ok: true, omo: { ...omo, categories: omo.categories.map(set) } });
    }
    return Response.json({ ok: true, job: started });
  }));
  return posted;
}

function renderPanel() {
  localStorage.setItem("toodo-locale", "en");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <MachinesPanel active />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

/** Opens the AI models by category on the card of `machine` and answers its list of built-in categories. */
async function openModels(machine: string) {
  const card = await screen.findByRole("listitem", { name: `Work computer ${machine}` });
  fireEvent.click(within(card).getByText("AI models by category"));
  return within(card).findByRole("list", { name: `AI model categories on ${machine}` });
}

/** Opens the Sign in menu under the AI sign-ins of `machine`, which offers the providers not signed in there. */
async function openSignInMenu(machine: string) {
  const name = `Sign in to an AI provider on ${machine}`;
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("menu", { name });
}

/** Opens the running sign-in of `provider` from its row and answers it in the dialog. */
async function openSignIn(provider: string) {
  fireEvent.click(await screen.findByRole("button", { name: `Continue the sign-in to ${provider}` }));
  return within(await screen.findByRole("dialog", { name: "AI sign-ins" })).findByRole("listitem", { name: `${provider} sign-in` });
}

function openOptions(picker: HTMLElement) {
  if (picker.getAttribute("aria-expanded") !== "true") fireEvent.click(picker);
  return document.getElementById(picker.getAttribute("aria-controls")!)!;
}

function optionNames(picker: HTMLElement) {
  const names = within(openOptions(picker)).getAllByRole("option").map((option) => option.textContent);
  fireEvent.click(picker);
  return names;
}

function chooseOption(picker: HTMLElement, name: string) {
  fireEvent.click(within(openOptions(picker)).getByRole("option", { name }));
}

/** A category's model picker, a Selector with a search field labeled with the category's name, and its reasoning level picker. */
const modelPicker = (row: HTMLElement) => within(row).getByRole("button", { name: new RegExp(`^${row.getAttribute("aria-label")}`) });
const reasoningPicker = (row: HTMLElement) => within(row).getByRole("combobox", { name: "Reasoning" });

describe("MachinesPanel", () => {
  it("lists the server host with a missing tool in the open and its versions in its details, and updates a tool only after the confirm step", async () => {
    const posted = serve([host, mini]);
    renderPanel();

    const server = await screen.findByRole("listitem", { name: "Work computer This server" });
    expect(within(server).getByText("AI agent tool not installed")).toBeInTheDocument();
    expect(within(server).getByRole("button", { name: "Install AI agent tool" })).toBeInTheDocument();
    expect(within(server).getByText("Linux")).toBeInTheDocument();
    const details = within(server).getByText("Technical details").closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(within(details).getByText("Work tool 0.1.22")).toBeInTheDocument();
    expect(within(details).getByText("runner 137aa4c")).toBeInTheDocument();
    const runner = screen.getByRole("listitem", { name: "Work computer mac-mini" });
    expect(within(runner).getByText(/the runner does not report tool versions yet/)).toBeInTheDocument();
    // A runner's settings are under Settings > Agent > Details, not on its card.
    expect(within(runner).queryByText("This runner's settings are changed on that machine, with dori runner setup.")).not.toBeInTheDocument();
    expect(within(runner).queryByRole("button", { name: "Update Work tool" })).not.toBeInTheDocument();

    fireEvent.click(within(details).getByRole("button", { name: "Update Work tool" }));
    expect(posted).toEqual([]);
    const confirm = within(server).getByRole("alertdialog", { name: "Update Work tool" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Run" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "install", machine: "local", tool: "hc" }]));
  });

  it("updates a tool on a runner that runs tool jobs, and says why an outdated runner cannot", async () => {
    const studio: MachineRow = { ...mini, label: "studio", tools: { hc: "0.1.20", omo: "5.1.80" }, toolsError: null, jobsUnavailable: "runner-outdated" };
    const posted = serve([host, { ...mini, tools: { hc: "0.1.22", omo: "5.1.84" }, toolsError: null }, studio]);
    renderPanel();

    const outdated = await screen.findByRole("listitem", { name: "Work computer studio" });
    expect(within(outdated).getByText(/needs a newer runner/)).toBeInTheDocument();
    expect(within(outdated).queryByRole("button", { name: "Update Work tool" })).not.toBeInTheDocument();
    const runner = screen.getByRole("listitem", { name: "Work computer mac-mini" });
    expect(within(runner).getByText(/Cannot tell which AI accounts are signed in/)).toBeInTheDocument();
    fireEvent.click(within(runner).getByRole("button", { name: "Update Work tool" }));
    const confirm = within(runner).getByRole("alertdialog", { name: "Update Work tool" });
    expect(within(confirm).getByText(/Update Work tool on mac-mini to its newest release/)).toBeInTheDocument();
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
    // The state badge and the button that signs it in.
    expect(within(row).getByText("Needs sign-in")).toBeInTheDocument();
    expect(within(row).getByText("Sign in again")).toBeInTheDocument();
    expect(within(row).getByRole("alert")).toHaveTextContent("Agents cannot use default: its sign-in expired");
    expect(within(row).getByRole("button", { name: "Sign in to Anthropic Subscription (Claude Pro/Max) again" })).toBeInTheDocument();
  });

  describe("with each account listed", () => {
    const held = (name: string, more: Partial<SignedInAccount> = {}): SignedInAccount => ({
      name, displayName: null, email: null, plan: null, state: "ready", environment: false, ...more,
    });
    const claudeWith = (...signedIn: SignedInAccount[]) => account(claude.id, claude.name, "oauth", {
      configured: true, source: "stored", accounts: signedIn.length, signedIn,
      needsSignIn: signedIn.filter((a) => a.state === "needs-sign-in").map((a) => a.name),
    });
    const home = held("default", { email: "ana@example.com", plan: "max" });
    const work = held("work", { email: "ana@work.example", state: "needs-sign-in" });
    const row = (accounts: readonly MachineAccount[], more: Partial<MachineRow> = {}): MachineRow =>
      ({ ...host, tools: { hc: "0.1.22", omo: "5.1.200" }, accounts, ...more });
    const accountRow = (name: string) => screen.findByRole("listitem", { name });

    it("shows its email, subscription and state, and signs the expired one alone in again", async () => {
      const posted = serve([row([claudeWith(home, work)])], [], undefined, { ...login, account: "work" });
      renderPanel();

      const ready = await accountRow("ana@example.com");
      expect(ready).toHaveTextContent(/default.*max.*Signed in/);
      expect(within(ready).queryByRole("alert")).toBeNull();
      const expired = await accountRow("ana@work.example");
      expect(within(expired).getByText("Needs sign-in")).toBeInTheDocument();
      expect(within(expired).getByRole("alert")).toHaveTextContent("Agents cannot use this account until you sign in again");
      fireEvent.click(within(expired).getByRole("button", { name: `Sign in to ${claude.name} as ana@work.example again` }));
      const dialog = await screen.findByRole("dialog", { name: "AI sign-ins" });
      expect(within(dialog).getByRole("listitem", { name: `${claude.name} sign-in (work)` })).toBeInTheDocument();
      expect(posted).toEqual([{ op: "login", machine: "local", provider: claude.id, authType: "oauth", account: "work" }]);
    });

    it.each([
      ["another account of the provider is left", [claudeWith(home, held("spare"))], /switch to another/],
      ["only an expired account of the provider is left", [claudeWith(home, work), account("openai", "OpenAI", "api_key", { configured: true, accounts: 1, signedIn: [held("default")] })], /No other Anthropic Subscription .* account works there/],
      ["no account that works is left", [claudeWith(home, work)], /No other AI account works there/],
    ])("removes an account only after a confirmation that names it and the computer: %s", async (_case, accounts, effect) => {
      const posted = serve([row(accounts, { label: "mac-mini" })], [], undefined, { ...login, kind: "account-remove", account: "default", signIn: null });
      renderPanel();

      fireEvent.click(within(await accountRow("ana@example.com")).getByRole("button", { name: `Remove ana@example.com from ${claude.name}` }));
      const dialog = await screen.findByRole("alertdialog", { name: "Remove ana@example.com from mac-mini?" });
      expect(dialog).toHaveTextContent(effect);
      expect(posted).toEqual([]);
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
      await vi.waitFor(() => expect(posted).toEqual([
        { op: "account-remove", machine: "mac-mini", provider: claude.id, authType: "oauth", account: "default" },
      ]));
    });

    it("says why an account of the environment, or of a provider that cannot be signed in here, lacks a button", async () => {
      serve([row([
        account("openrouter", "OpenRouter", "api_key", { configured: true, source: "environment", envName: "OPENROUTER_API_KEY", accounts: 1, signedIn: [held("env", { environment: true })] }),
        account("github-copilot", "GitHub Copilot", "oauth", { configured: true, source: "stored", accounts: 1, blocked: "device-code-hidden", signedIn: [held("octo")] }),
      ])]);
      renderPanel();

      const environment = await accountRow("env");
      expect(environment).toHaveTextContent("Set by OPENROUTER_API_KEY on that computer, so it can be neither signed in again nor removed here.");
      expect(within(environment).queryByRole("button")).toBeNull();
      const copilot = await accountRow("GitHub Copilot (Sign-in)");
      expect(copilot).toHaveTextContent(/Cannot be signed in from here/);
      expect(within(copilot).getAllByRole("button").map((button) => button.textContent)).toEqual(["Remove"]);
    });

    it("says why the last removal of an account failed", async () => {
      const failed: MachineJob = { ...login, kind: "account-remove", account: "work", state: "failed", signIn: null, log: "$ omo\nthe sign-in is shared\n" };
      serve([row([claudeWith(home, work)])], [failed]);
      renderPanel();
      expect(await within(await accountRow("ana@work.example")).findByText("The account could not be removed: the sign-in is shared")).toBeInTheDocument();
      expect(within(await accountRow("ana@example.com")).queryByRole("alert")).toBeNull();
    });

    it.each([
      {
        kind: "sign-in", provider: claudeWith(home, work), item: `${claude.name} (Sign-in)`, button: `Add an account to ${claude.name}`,
        text: /^Add account$/, notes: 1,
      },
      {
        kind: "API key", provider: account("openai", "OpenAI", "api_key", { configured: true, source: "stored", accounts: 1, signedIn: [held("default")] }),
        item: "OpenAI (API key)", button: "Add an API key for OpenAI", text: /^Add key$/, notes: 0,
      },
    ])("adds one more $kind to its provider from under its accounts, and shows its sign-in", async ({ provider, item, button, text, notes }) => {
      const { id, name, authType } = provider;
      const posted = serve([row([{ ...provider, canAdd: true }])], [], undefined, { ...login, provider: { id, name, authType } });
      renderPanel();

      const listed = await accountRow(item);
      const add = within(listed).getByRole("button", { name: button });
      expect(add).toHaveTextContent(text);
      // It follows the accounts rather than sitting among them.
      expect(within(listed).getByRole("list", { name: `Accounts of ${name}` }).compareDocumentPosition(add)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      fireEvent.click(add);
      const dialog = await screen.findByRole("dialog", { name: "AI sign-ins" });
      expect(within(dialog).getByRole("listitem", { name: `${name} sign-in` })).toBeInTheDocument();
      // Only an OAuth sign-in can land on an account the browser is still signed in to.
      expect(within(dialog).queryAllByText(/private window/)).toHaveLength(notes);
      expect(posted).toEqual([{ op: "login", machine: "local", provider: id, authType, add: true }]);
    });

    it.each([
      ["omo cannot add one there", { ...claudeWith(home, work), canAdd: false }],
      ["the computer does not say whether omo can", claudeWith(home, work)],
      ["it cannot be signed in from here", { ...claudeWith(home, work), canAdd: false, blocked: "browser-only" as const }],
    ])("offers to add no account to a provider when %s", async (_case, provider) => {
      serve([row([provider])]);
      renderPanel();

      const listed = await accountRow(`${claude.name} (Sign-in)`);
      expect(within(listed).queryByRole("button", { name: `Add an account to ${claude.name}` })).toBeNull();
    });

    it.each([
      ["one more can be added", { ...claudeWith(home, work), canAdd: true }],
      ["it is not known whether one more can be added", claudeWith(home, work)],
    ])("continues a running sign-in of a new account from under the accounts, in place of Add account, when %s", async (_case, provider) => {
      serve([row([provider])], [login]);
      renderPanel();

      const listed = await accountRow(`${claude.name} (Sign-in)`);
      expect(within(listed).queryByRole("button", { name: `Add an account to ${claude.name}` })).toBeNull();
      const resume = within(listed).getByRole("button", { name: `Continue the sign-in to ${claude.name}` });
      expect(within(listed).getByRole("list", { name: `Accounts of ${claude.name}` }).compareDocumentPosition(resume)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      fireEvent.click(resume);
      const dialog = await screen.findByRole("dialog", { name: "AI sign-ins" });
      expect(within(dialog).getByRole("listitem", { name: `${claude.name} sign-in` })).toBeInTheDocument();
    });

    it("does not say the browser may be signed in to a listed account when it signs that account in again", async () => {
      serve([row([{ ...claudeWith(home, work), canAdd: true }])], [], undefined, { ...login, account: "work" });
      renderPanel();

      fireEvent.click(within(await accountRow("ana@work.example")).getByRole("button", { name: `Sign in to ${claude.name} as ana@work.example again` }));
      const dialog = await screen.findByRole("dialog", { name: "AI sign-ins" });
      expect(within(dialog).getByRole("listitem", { name: `${claude.name} sign-in (work)` })).toBeInTheDocument();
      expect(within(dialog).queryByText(/private window/)).toBeNull();
    });

    it("adds an account to a provider the environment alone signs in from its row, and offers it in the Sign in menu only when its row cannot", async () => {
      const fromEnvironment = (id: string, name: string, envName: string, more: Partial<MachineAccount> = {}) => account(id, name, "api_key", {
        configured: true, source: "environment", envName, accounts: 1, signedIn: [held("env", { environment: true })], ...more,
      });
      serve([row([fromEnvironment("openrouter", "OpenRouter", "OPENROUTER_API_KEY", { canAdd: true }), fromEnvironment("openai", "OpenAI", "OPENAI_API_KEY")])]);
      renderPanel();

      expect(within(await accountRow("OpenRouter (API key)")).getByRole("button", { name: "Add an API key for OpenRouter" })).toHaveTextContent(/^Add key$/);
      expect(within(await accountRow("OpenAI (API key)")).queryByRole("button", { name: "Add an API key for OpenAI" })).toBeNull();
      const menu = await openSignInMenu("This server");
      expect(within(menu).getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual(["Enter an API key for OpenAI"]);
    });
  });

  it("lists only the providers signed in on a computer, and offers the others in its Sign in menu, saying why one cannot be signed in here", async () => {
    const posted = serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }]);
    renderPanel();

    const signedIn = await screen.findByRole("list", { name: "AI provider sign-ins on This server" });
    expect(within(signedIn).getAllByRole("listitem").map((row) => row.getAttribute("aria-label"))).toEqual([
      "Anthropic Subscription (Claude Pro/Max) (Sign-in)", "OpenRouter (API key)",
    ]);
    const claudeRow = within(signedIn).getByRole("listitem", { name: "Anthropic Subscription (Claude Pro/Max) (Sign-in)" });
    expect(within(claudeRow).getByText("Signed in (2 accounts)")).toBeInTheDocument();
    expect(within(claudeRow).getByRole("button", { name: "Sign in to Anthropic Subscription (Claude Pro/Max) again" })).toBeInTheDocument();
    const openrouter = within(signedIn).getByRole("listitem", { name: "OpenRouter (API key)" });
    expect(within(openrouter).getByText("Set by OPENROUTER_API_KEY")).toBeInTheDocument();

    // The sign-ins first, then the API keys; a provider in both is told apart by what its row starts.
    const menu = await openSignInMenu("This server");
    const signIns = within(menu).getByRole("group", { name: "Sign in with an account" });
    expect(within(signIns).getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual([
      "Sign in to ChatGPT Subscription (Plus/Pro)", "Sign in to GitHub Copilot",
    ]);
    const copilot = within(signIns).getByRole("menuitem", { name: "Sign in to GitHub Copilot" });
    expect(copilot).toHaveAttribute("aria-disabled", "true");
    // A disabled row is drawn faint, so its reason is its description and is listed under the rows instead.
    expect(copilot).toHaveAttribute("aria-description", "Sign in on that computer: the code to enter does not reach here.");
    expect(copilot).not.toHaveTextContent(/the code to enter does not reach here/);
    expect(screen.getByText("GitHub Copilot: Sign in on that computer: the code to enter does not reach here.")).toBeInTheDocument();
    const keys = within(menu).getByRole("group", { name: "Enter an API key" });
    expect(within(keys).getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual([
      "Enter an API key for Anthropic Subscription (Claude Pro/Max)",
    ]);
    const claudeKey = within(keys).getByRole("menuitem", { name: "Enter an API key for Anthropic Subscription (Claude Pro/Max)" });
    expect(claudeKey).toHaveTextContent(/Replaces this provider's sign-in/);

    fireEvent.click(copilot);
    fireEvent.click(claudeKey);
    await vi.waitFor(() => expect(posted).toEqual([{ op: "login", machine: "local", provider: "anthropic-subscription", authType: "api_key" }]));
    expect(await screen.findByRole("dialog", { name: "AI sign-ins" })).toBeInTheDocument();
  });

  it("shows the sign-in a provider chosen in the Sign in menu starts in a dialog over the list", async () => {
    const chatgpt = { id: "chatgpt-subscription", name: "ChatGPT Subscription (Plus/Pro)", authType: "oauth" } as const;
    const started: MachineJob = { ...login, id: "job-4", provider: chatgpt, signIn: { url: null, ask: null, options: null, secret: false } };
    const posted = serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }], [], undefined, started);
    renderPanel();

    const trigger = await screen.findByRole("button", { name: "Sign in to an AI provider on This server" });
    expect(trigger).toHaveTextContent(/^Sign in$/);
    fireEvent.click(trigger);
    const menu = await screen.findByRole("menu", { name: "Sign in to an AI provider on This server" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Sign in to ChatGPT Subscription (Plus/Pro)" }));
    const dialog = await screen.findByRole("dialog", { name: "AI sign-ins" });
    expect(posted).toEqual([{ op: "login", machine: "local", provider: "chatgpt-subscription", authType: "oauth" }]);
    expect(within(dialog).getByText("Preparing the sign-in...")).toHaveAttribute("role", "status");
    expect(within(dialog).getByRole("button", { name: "Cancel the ChatGPT Subscription (Plus/Pro) sign-in" })).toBeInTheDocument();
  });

  it("opens a running sign-in again from its provider's row", async () => {
    serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }], [login]);
    renderPanel();

    const signedIn = await screen.findByRole("list", { name: "AI provider sign-ins on This server" });
    const claudeRow = within(signedIn).getByRole("listitem", { name: "Anthropic Subscription (Claude Pro/Max) (Sign-in)" });
    const resume = within(claudeRow).getByRole("button", { name: "Continue the sign-in to Anthropic Subscription (Claude Pro/Max)" });
    expect(resume).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(resume);
    const dialog = await screen.findByRole("dialog", { name: "AI sign-ins" });
    expect(within(dialog).getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("href", "https://claude.com/cai/oauth/authorize?code=true");
    expect(within(dialog).getByRole("form", { name: "Finish the sign-in" })).toBeInTheDocument();
  });

  it("keeps a provider that is not signed in on the list while its sign-in runs, so its row opens that sign-in again", async () => {
    const chatgpt = { id: "chatgpt-subscription", name: "ChatGPT Subscription (Plus/Pro)", authType: "oauth" } as const;
    serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }], [{ ...login, provider: chatgpt }]);
    renderPanel();

    const signedIn = await screen.findByRole("list", { name: "AI provider sign-ins on This server" });
    const row = within(signedIn).getByRole("listitem", { name: "ChatGPT Subscription (Plus/Pro) (Sign-in)" });
    expect(within(row).getByText("Not signed in")).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "Continue the sign-in to ChatGPT Subscription (Plus/Pro)" }));
    const dialog = await screen.findByRole("dialog", { name: "AI sign-ins" });
    expect(within(dialog).getByRole("listitem", { name: "ChatGPT Subscription (Plus/Pro) sign-in" })).toBeInTheDocument();
  });

  it("shows a running sign-in's page and sends the code pasted from it, with no log", async () => {
    const posted = serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }], [login]);
    renderPanel();

    const job = await openSignIn("Anthropic Subscription (Claude Pro/Max)");
    expect(within(job).getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("href", "https://claude.com/cai/oauth/authorize?code=true");
    expect(job).not.toHaveTextContent("omo --mode rpc");
    expect(screen.getByRole("button", { name: "Sign in to an AI provider on This server" })).toHaveAttribute("aria-disabled", "true");
    const form = within(job).getByRole("form", { name: "Finish the sign-in" });
    expect(within(form).getByRole("button", { name: "Send" })).toHaveAttribute("aria-disabled", "true");
    const field = within(form).getByLabelText("Paste the code Anthropic shows after you sign in:");
    expect(field).toHaveAttribute("type", "text");
    fireEvent.change(field, { target: { value: "abc#def" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "login-answer", job: "job-1", value: "abc#def" }]));
  });

  it.each([
    {
      case: "omo's choices as buttons", provider: { id: "chatgpt-subscription", name: "ChatGPT Subscription (Plus/Pro)", authType: "oauth" as const },
      signIn: { url: null, ask: "Which service hosts your account?", options: ["Region one", "Region two"], secret: false },
      reply: (job: HTMLElement) => fireEvent.click(within(within(job).getByRole("group", { name: "Which service hosts your account?" })).getByRole("button", { name: "Region two" })),
      value: "Region two",
    },
    {
      case: "a field that hides an API key as it is typed", provider: { id: "openrouter", name: "OpenRouter", authType: "api_key" as const },
      signIn: { url: null, ask: "API key for OpenRouter", options: null, secret: true },
      reply: (job: HTMLElement) => {
        const field = within(job).getByLabelText("API key for OpenRouter");
        expect(field).toHaveAttribute("type", "password");
        fireEvent.change(field, { target: { value: "sk-test" } });
        fireEvent.click(within(job).getByRole("button", { name: "Send" }));
      },
      value: "sk-test",
    },
  ])("answers a sign-in that asks with $case", async ({ provider, signIn, reply, value }) => {
    const posted = serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }], [{ ...login, provider, signIn }]);
    renderPanel();

    const job = await openSignIn(provider.name);
    expect(within(job).queryByRole("link", { name: "Open the sign-in page" })).not.toBeInTheDocument();
    reply(job);
    await vi.waitFor(() => expect(posted).toEqual([{ op: "login-answer", job: "job-1", value }]));
  });

  it("closes a cancelled sign-in once it has ended, and another one can start then", async () => {
    const machines = [{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }];
    const posted = serve(machines, [login], undefined, login);
    renderPanel();

    const job = await openSignIn("Anthropic Subscription (Claude Pro/Max)");
    const cancel = within(job).getByRole("button", { name: "Cancel the Anthropic Subscription (Claude Pro/Max) sign-in" });
    fireEvent.click(cancel);
    // omo has not let go of the sign-in yet, so nothing else may start.
    await vi.waitFor(() => expect(cancel).toHaveTextContent("Canceling..."));
    expect(posted).toEqual([{ op: "cancel", job: "job-1" }]);
    const signIn = screen.getByRole("button", { name: "Sign in to an AI provider on This server" });
    expect(signIn).toHaveAttribute("aria-disabled", "true");

    sendJob({ ...login, state: "cancelled", endedAt: 2, signIn: null });
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "AI sign-ins" })).not.toBeInTheDocument());
    expect(signIn).not.toHaveAttribute("aria-disabled", "true");
  });

  it("says why a sign-in failed in one line, with no exit code or log", async () => {
    serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts }], [login]);
    renderPanel();

    const job = await openSignIn("Anthropic Subscription (Claude Pro/Max)");
    sendJob({ ...login, state: "failed", endedAt: 2, exitCode: 1, signIn: null, log: "$ omo --mode rpc\nSigning in\nThe code was rejected.\n" });
    expect(await within(job).findByRole("alert")).toHaveTextContent(/^The sign-in failed: The code was rejected\.$/);
    expect(job).not.toHaveTextContent(/exit code|omo --mode rpc|Signing in/);
    expect(within(job).queryByRole("button")).toBeNull();
  });

  it("shows a tool's update in its button's place: that it runs, why it failed with a retry, and that it is done", async () => {
    const update: MachineJob = { ...login, kind: "install", tool: "hc", provider: null, signIn: null, command: "hc update", log: "$ hc update\n" };
    const posted = serve([{ ...host, tools: { hc: "0.1.22", omo: null } }], [update], undefined, { ...update, id: "job-2", startedAt: 2 });
    renderPanel();

    const server = await screen.findByRole("listitem", { name: "Work computer This server" });
    expect(within(server).getByText("Updating Work tool…")).toBeInTheDocument();
    expect(within(server).queryByRole("button", { name: "Update Work tool" })).toBeNull();

    sendJob({ ...update, state: "failed", endedAt: 2, exitCode: 7, log: "$ hc update\nresolving\nnetwork timeout\n" });
    expect(await within(server).findByText("Work tool could not be updated: network timeout")).toBeInTheDocument();
    expect(server).not.toHaveTextContent(/resolving|exit code/);
    fireEvent.click(within(server).getByRole("button", { name: "Try Work tool again" }));
    expect(await within(server).findByText("Updating Work tool…")).toBeInTheDocument();
    expect(posted).toEqual([{ op: "install", machine: "local", tool: "hc" }]);

    sendJob({ ...update, id: "job-2", startedAt: 2, state: "succeeded", endedAt: 3, exitCode: 0, version: "0.1.23" });
    expect(await within(server).findByText("Work tool is now 0.1.23.")).toBeInTheDocument();
    expect(within(server).getByRole("button", { name: "Update Work tool" })).toBeInTheDocument();
  });

  it("folds the AI sign-ins into one line with their count, and opens them with a badge when one must be made again", async () => {
    const [claudeAccount, , , , openrouter] = accounts;
    const tools = { hc: "0.1.22", omo: "5.1.84" };
    serve([
      { ...host, tools, accounts: [claudeAccount, openrouter] },
      { ...mini, tools, accounts: [{ ...claudeAccount, needsSignIn: ["default"] }, openrouter] },
    ]);
    renderPanel();

    const folded = within(await screen.findByRole("listitem", { name: "Work computer This server" })).getByText(/^AI sign-ins/);
    expect(folded).toHaveTextContent(/^AI sign-ins · 3 accounts$/);
    expect(folded.closest("details")).not.toHaveAttribute("open");
    const opened = within(screen.getByRole("listitem", { name: "Work computer mac-mini" })).getByText(/^AI sign-ins/);
    expect(opened).toHaveTextContent(/^AI sign-ins · 3 accountsNeeds sign-in$/);
    expect(opened.closest("details")).toHaveAttribute("open");
  });

  it("keeps git's version in the details and says nothing of a sign-in that works, is unknown or that an older runner does not check", async () => {
    serve([
      { ...host, git: { git: "2.47.1", gh: "2.63.0", ghAuth: null, pushAuth: null } },
      runner("studio", "darwin", { git: "2.39.5", gh: "2.63.0", ghAuth: false }),
      runner("air", "darwin", { git: "2.39.5", gh: "2.63.0", ghAuth: true, pushAuth: true }),
      mini,
    ]);
    renderPanel();

    const server = await screen.findByRole("listitem", { name: "Work computer This server" });
    const details = within(server).getByText("Technical details").closest("details")!;
    expect(within(details).getByText("git 2.47.1")).toBeInTheDocument();
    // studio reports no pushAuth, as a runner from before the sign-in checks: its gh fields say nothing.
    for (const name of ["This server", "studio", "air"]) {
      const card = screen.getByRole("listitem", { name: `Work computer ${name}` });
      expect(within(card).queryAllByText(/GitHub|\bgh\b/)).toEqual([]);
    }
    // A runner that does not report git shows nothing for it.
    const outdated = screen.getByRole("listitem", { name: "Work computer mac-mini" });
    expect(within(outdated).queryAllByText(/\bgit\b/)).toEqual([]);
  });

  it("says how to install git on a machine that lacks it, for its OS, with no word of gh", async () => {
    const none: MachineGit = { git: null, gh: null, ghAuth: null };
    serve([runner("air", "darwin", none), runner("box", "linux", { git: null, gh: "2.63.0", ghAuth: false }), runner("pc", "windows", none)]);
    renderPanel();

    const air = await screen.findByRole("listitem", { name: "Work computer air" });
    expect(within(air).getByText("git not installed")).toBeInTheDocument();
    expect(within(air).getByText("xcode-select --install").closest("p")).toHaveTextContent("air");
    expect(within(air).getByText("brew install git")).toBeInTheDocument();
    const box = screen.getByRole("listitem", { name: "Work computer box" });
    expect(within(box).getByText("git not installed")).toBeInTheDocument();
    expect(within(box).getByText("sudo apt install git").closest("p")).toHaveTextContent("box");
    const pc = screen.getByRole("listitem", { name: "Work computer pc" });
    expect(within(pc).getByText("git not installed")).toBeInTheDocument();
    expect(within(pc).getByRole("link", { name: "git-scm.com/downloads" })).toHaveAttribute("href", "https://git-scm.com/downloads");
    for (const card of [air, box, pc]) {
      expect(within(card).queryAllByText(/GitHub|\bgh\b/)).toEqual([]);
      // git's download page, where the hints name no install command, is the only page a card links to.
      expect(within(card).queryAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(card === pc ? ["https://git-scm.com/downloads"] : []);
    }
  });

  it("says where to get gh when a computer lacks it, and how to sign in when it is signed out", async () => {
    serve([host, runner("studio", "darwin", { git: "2.47.1", gh: null, ghAuth: null, pushAuth: true })]);
    renderPanel();
    const missing = await screen.findByRole("listitem", { name: "Work computer studio" });
    expect(within(missing).getByText("GitHub CLI (gh) not installed")).toBeInTheDocument();
    expect(within(missing).getByRole("link", { name: "cli.github.com" })).toHaveAttribute("href", "https://cli.github.com");
    cleanup();

    serve([{ ...host, git: { git: "2.47.1", gh: "2.63.0", ghAuth: false, pushAuth: true } }]);
    renderPanel();
    const signedOut = await screen.findByRole("listitem", { name: "Work computer This server" });
    expect(within(signedOut).getByText("GitHub CLI (gh) not signed in to GitHub")).toBeInTheDocument();
    expect(within(signedOut).getByText("gh auth login").closest("p")).toHaveTextContent("this server");
    expect(within(signedOut).queryByRole("link", { name: "cli.github.com" })).not.toBeInTheDocument();
  });

  it("says on the server and on runners that agents cannot push without a git sign-in, with the commands that add one", async () => {
    serve([
      { ...host, git: { git: "2.47.1", gh: "2.63.0", ghAuth: true, pushAuth: false } },
      runner("studio", "darwin", { git: "2.39.5", gh: "2.63.0", ghAuth: true, pushAuth: false }),
    ]);
    renderPanel();
    for (const [name, where] of [["This server", "this server"], ["studio", "studio"]]) {
      const card = await screen.findByRole("listitem", { name: `Work computer ${name}` });
      expect(within(card).getByText("git not signed in to GitHub")).toBeInTheDocument();
      expect(within(card).getByText("gh auth login").closest("p")).toHaveTextContent(where!);
      expect(within(card).getByText("gh auth setup-git")).toBeInTheDocument();
      expect(within(card).queryByText(/^GitHub CLI/)).not.toBeInTheDocument();
    }
  });

  it("names no internal tool outside the technical details of a healthy computer", async () => {
    const signedIn = accounts.filter((a) => a.configured);
    serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts: signedIn }]);
    renderPanel();

    const server = await screen.findByRole("listitem", { name: "Work computer This server" });
    const outside = server.cloneNode(true) as HTMLElement;
    within(outside).getByText("Technical details").closest("details")!.remove();
    expect(within(outside).queryAllByText(/\b(hc|omo|gh)\b/)).toEqual([]);
    // Both providers omo lists are signed in: the list shows them, and no Sign in button is left.
    const list = within(server).getByRole("list", { name: "AI provider sign-ins on This server" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(server).queryByRole("button", { name: "Sign in to an AI provider on This server" })).not.toBeInTheDocument();
  });

  it("asks for a sign-in on a computer where none is signed in, and starts one from the Sign in menu", async () => {
    const posted = serve([{ ...host, tools: { hc: "0.1.22", omo: "5.1.84" }, accounts: accounts.filter((a) => !a.configured) }]);
    renderPanel();

    const server = await screen.findByRole("listitem", { name: "Work computer This server" });
    expect(within(server).getByText(/^AI sign-ins/)).toHaveTextContent(/^AI sign-insNot signed in$/);
    expect(within(server).getByText(/No AI account is signed in on this computer yet/)).toBeInTheDocument();
    expect(within(server).queryByRole("list", { name: "AI provider sign-ins on This server" })).not.toBeInTheDocument();
    const menu = await openSignInMenu("This server");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual([
      "Sign in to ChatGPT Subscription (Plus/Pro)", "Sign in to GitHub Copilot", "Enter an API key for Anthropic Subscription (Claude Pro/Max)",
    ]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Sign in to ChatGPT Subscription (Plus/Pro)" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "login", machine: "local", provider: "chatgpt-subscription", authType: "oauth" }]));
  });

  it("asks for a computer's AI models by category only once they are opened, the built-in categories first", async () => {
    serve([host, mini], [], omo);
    renderPanel();

    const runner = await screen.findByRole("listitem", { name: "Work computer mac-mini" });
    // The host reads the omo.jsonc of no runner it cannot reach over ssh.
    expect(within(runner).queryByText("AI models by category")).not.toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.map(([path]) => path)).not.toContain("/api/machines/local/omo");

    const builtIn = await openModels("This server");
    expect(within(builtIn).getAllByRole("listitem").map((row) => row.getAttribute("aria-label"))).toEqual(["architect", "quick", "deep"]);
    const added = screen.getByRole("list", { name: "Other categories in this file" });
    expect(within(added).getAllByRole("listitem").map((row) => row.getAttribute("aria-label"))).toEqual(["docs"]);
    expect(screen.getByText("/home/owner/.omo/omo.jsonc")).toBeInTheDocument();
    expect(screen.getByText("The model list may be incomplete: github-copilot: the auth check failed")).toBeInTheDocument();

    const architect = within(builtIn).getByRole("listitem", { name: "architect" });
    expect(modelPicker(architect)).toHaveTextContent("anthropic/claude-opus-4-5");
    expect(reasoningPicker(architect)).toHaveTextContent("High");
    expect(optionNames(reasoningPicker(architect))).toEqual(["Default", "Minimal", "Low", "Medium", "High", "Extra high", "Max"]);
    expect(modelPicker(within(builtIn).getByRole("listitem", { name: "quick" }))).toHaveTextContent("Not set (built-in default)");
    expect(within(builtIn).getByRole("listitem", { name: "deep" })).toHaveTextContent("The file also lists 2 fallback models for this category.");
    // A model set in the file by hand stays offered though the computer does not list it.
    expect(optionNames(modelPicker(within(added).getByRole("listitem", { name: "docs" })))).toEqual([
      "Not set (built-in default)", "anthropic/claude-opus-4-5", "anthropic/claude-sonnet-4-5", "openai/gpt-5.2", "ollama/qwen3-coder",
    ]);
  });

  it("saves a category's model and reasoning level together", async () => {
    const posted = serve([host], [], omo);
    renderPanel();

    const quick = within(await openModels("This server")).getByRole("listitem", { name: "quick" });
    chooseOption(modelPicker(quick), "anthropic/claude-sonnet-4-5");
    chooseOption(reasoningPicker(quick), "Medium");
    expect(posted).toEqual([]);
    fireEvent.click(within(quick).getByRole("button", { name: "Save quick" }));
    await vi.waitFor(() => expect(posted).toEqual([
      { op: "omo-model-set", machine: "local", category: "quick", model: "anthropic/claude-sonnet-4-5", reasoning: "medium" },
    ]));
    expect(await within(quick).findByText("Saved.")).toBeInTheDocument();
    expect(modelPicker(quick)).toHaveTextContent("anthropic/claude-sonnet-4-5");
    expect(reasoningPicker(quick)).toHaveTextContent("Medium");
  });

  it("clears a category's model, and its reasoning level with it", async () => {
    const posted = serve([host], [], omo);
    renderPanel();

    const deep = within(await openModels("This server")).getByRole("listitem", { name: "deep" });
    chooseOption(modelPicker(deep), "Not set (built-in default)");
    expect(reasoningPicker(deep)).toHaveTextContent("Default");
    fireEvent.click(within(deep).getByRole("button", { name: "Save deep" }));
    await vi.waitFor(() => expect(posted).toEqual([{ op: "omo-model-set", machine: "local", category: "deep", model: "", reasoning: "" }]));
    expect(await within(deep).findByText("Saved.")).toBeInTheDocument();
    expect(within(deep).queryByText(/fallback models/)).not.toBeInTheDocument();
  });

  it("says why a computer's omo.jsonc cannot be read, with nothing to change", async () => {
    serve([host], [], { ...omo, error: "/home/owner/.omo/omo.jsonc: omo.jsonc is not a JSONC object", categories: [category("architect")] });
    renderPanel();

    const builtIn = await openModels("This server");
    const server = screen.getByRole("listitem", { name: "Work computer This server" });
    expect(within(server).getByRole("alert")).toHaveTextContent("omo.jsonc is not a JSONC object");
    expect(modelPicker(within(builtIn).getByRole("listitem", { name: "architect" }))).toHaveAttribute("aria-disabled", "true");
  });
});
