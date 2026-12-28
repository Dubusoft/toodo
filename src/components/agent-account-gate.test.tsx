import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentAccountGate } from "@/components/agent-account-gate";
import { I18nProvider } from "@/lib/i18n";
import type { MachineAccount, MachineJob, MachineRequest, MachineRow } from "@/lib/machines";
import { useMachines } from "@/web/machines";

const TOKEN_KEY = "toodo-server-token";
const TITLE = "Dori can't start yet";

const account = (id: string, name: string, authType: MachineAccount["authType"]): MachineAccount => ({
  id, name, authType, configured: false, source: null, envName: null, accounts: null, blocked: null,
});
const claude = account("anthropic-subscription", "Anthropic Subscription (Claude Pro/Max)", "oauth");
const chatgpt = account("chatgpt-subscription", "ChatGPT Subscription (Plus/Pro)", "oauth");
const signedIn = (provider: MachineAccount, more: Partial<MachineAccount> = {}): MachineAccount => ({
  ...provider, configured: true, source: "stored", accounts: 1, ...more,
});
const expired = (provider: MachineAccount) => signedIn(provider, { needsSignIn: ["default"] });

const host = (accounts: readonly MachineAccount[] | null, more: Partial<MachineRow> = {}): MachineRow => ({
  label: "local", name: null, state: "connected", version: "137aa4c", os: "linux", tools: { hc: "0.1.22", omo: "5.1.84" }, toolsError: null,
  git: { git: "2.47.1", gh: "2.63.0", ghAuth: true }, jobsUnavailable: null, accounts, config: true, omo: true, ...more,
});
const runner: MachineRow = { ...host([chatgpt]), label: "mac-mini", os: "darwin", config: false };
const signIn: MachineJob = {
  id: "job-1", kind: "login", tool: "omo", provider: { id: claude.id, name: claude.name, authType: "oauth" }, account: null, machine: "local", state: "running",
  command: "omo --mode rpc (sign in anthropic-subscription)", startedAt: 1, endedAt: null,
  log: "$ omo --mode rpc (sign in anthropic-subscription)\n", exitCode: null, version: null,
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/**
 * The server: lists the machines and jobs `server` holds when asked; a POST is recorded and answered with the running
 * sign-in. The job stream stays open and quiet.
 */
function serve(machines: readonly MachineRow[], jobs: readonly MachineJob[] = []) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const server = { machines, jobs, posted: [] as MachineRequest[] };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    if (path === "/api/machines/jobs") return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    expect(path).toBe("/api/machines");
    if (init?.method !== "POST") return Response.json({ ok: true, machines: server.machines, jobs: server.jobs });
    server.posted.push(JSON.parse(String(init.body)) as MachineRequest);
    return Response.json({ ok: true, job: signIn });
  }));
  return server;
}

/** Shows once the machines are listed: the gate draws what it shows for them in the same render. */
function Listed() {
  return useMachines(true).data ? <p>Listed</p> : null;
}

function renderGate() {
  localStorage.setItem("toodo-locale", "en");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <AgentAccountGate active />
        <Listed />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe("AgentAccountGate", () => {
  it.each([
    {
      case: "no AI account is signed in",
      accounts: [claude, chatgpt],
      // The providers that are not signed in are offered in the Sign in menu.
      press: [
        { role: "button", name: "Sign in to an AI provider on This server" },
        { role: "menuitem", name: "Sign in to ChatGPT Subscription (Plus/Pro)" },
      ],
      provider: "chatgpt-subscription",
    },
    {
      case: "every AI account signed in must sign in again",
      accounts: [expired(claude), chatgpt],
      press: [{ role: "button", name: "Sign in to Anthropic Subscription (Claude Pro/Max) again" }],
      provider: "anthropic-subscription",
    },
  ])("says Dori cannot start when $case on the server, and starts a sign-in there", async ({ accounts, press, provider }) => {
    const server = serve([host(accounts), runner]);
    renderGate();

    const gate = await screen.findByRole("region", { name: TITLE });
    expect(gate).toHaveTextContent("Dori's lead and lanes cannot start until an AI account is signed in on this server.");
    for (const { role, name } of press) fireEvent.click(await screen.findByRole(role, { name }));
    await waitFor(() => expect(server.posted).toEqual([{ op: "login", machine: "local", provider, authType: "oauth" }]));
    // What the sign-in asks shows over the conversation, where its button was pressed.
    const dialog = await screen.findByRole("dialog", { name: "AI sign-ins" });
    expect(within(dialog).getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("href", "https://claude.com/cai/oauth/authorize?code=true");
  });

  it.each([
    { case: "an AI account is signed in on the server", machines: [host([expired(claude), signedIn(chatgpt)])] },
    { case: "the server's AI sign-ins are unknown", machines: [host(null)] },
    { case: "the AI agent tool is not installed on the server", machines: [host(null, { tools: { hc: "0.1.22", omo: null } })] },
    { case: "the server's tools cannot be installed from here", machines: [host([claude], { jobsUnavailable: "runner-outdated" })] },
    { case: "the server's computer is not listed", machines: [runner] },
  ])("shows nothing when $case", async ({ machines }) => {
    serve(machines);
    const { container } = renderGate();

    await screen.findByText("Listed");
    expect(container).toHaveTextContent(/^Listed$/);
  });

  it("finishes a running sign-in in place, and hides once the account is signed in", async () => {
    const server = serve([host([claude, chatgpt])], [signIn]);
    renderGate();

    const gate = await screen.findByRole("region", { name: TITLE });
    const job = within(gate).getByRole("listitem", { name: "Anthropic Subscription (Claude Pro/Max) sign-in" });
    expect(within(job).getByRole("link", { name: "Open the sign-in page" })).toHaveAttribute("href", "https://claude.com/cai/oauth/authorize?code=true");
    expect(within(gate).getByRole("button", { name: "Sign in to an AI provider on This server" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(within(job).getByLabelText("Paste the code Anthropic shows after you sign in:"), { target: { value: "abc#def" } });
    server.machines = [host([signedIn(claude), chatgpt])];
    server.jobs = [{ ...signIn, state: "succeeded", endedAt: 2, signIn: null }];
    fireEvent.click(within(job).getByRole("button", { name: "Send" }));

    await waitFor(() => expect(screen.queryByRole("region", { name: TITLE })).not.toBeInTheDocument());
    expect(server.posted).toEqual([{ op: "login-answer", job: "job-1", value: "abc#def" }]);
  });

  it("shows how the latest sign-in on the server ended when it failed, and no older one", async () => {
    const failed = (id: string, startedAt: number, log: string): MachineJob => ({
      ...signIn, id, startedAt, state: "failed", endedAt: startedAt + 1, exitCode: 1, signIn: null, log,
    });
    serve([host([claude, chatgpt])], [failed("job-0", 0, "An older failure\n"), failed("job-1", 2, "The code was rejected.\n")]);
    renderGate();

    const gate = await screen.findByRole("region", { name: TITLE });
    const job = within(gate).getByRole("listitem", { name: "Anthropic Subscription (Claude Pro/Max) sign-in" });
    expect(within(job).getByText("Failed")).toBeInTheDocument();
    expect(within(job).getByLabelText("Log of Anthropic Subscription (Claude Pro/Max) sign-in")).toHaveTextContent("The code was rejected.");
    expect(gate).not.toHaveTextContent("An older failure");
  });
});
