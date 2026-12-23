// First, so its mocks of the bindings are in place before the panel imports them.
import { setUpApp } from "@/test/app";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubSettings } from "@/components/github-settings";
import { I18nProvider } from "@/lib/i18n";
import type { GitHubInstallation, GitHubView } from "@/lib/remote-access";
import { openUrl } from "@/web/opener";
import { credentials } from "@/web/session";

const serverFetch = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Response>>());
vi.mock("@/web/connection", async (original) => ({ ...(await original<typeof import("@/web/connection")>()), serverFetch }));
vi.mock("@/web/opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/web/session", async (original) => ({ ...(await original<typeof import("@/web/session")>()), credentials: vi.fn() }));

const SIGNED_IN = { Authorization: "Bearer device-token" };
const INSTALL_URL = "https://github.com/apps/toodo-connector-for-github/installations/new";
const FINISH_NOTE = "Finish installing on GitHub, choosing the repositories, then come back here.";

function installation(installationId: number, account: string, overrides: Partial<GitHubInstallation> = {}): GitHubInstallation {
  return {
    installationId,
    account,
    repositorySelection: "selected",
    repositories: [`${account}/toodo`],
    repositoryCount: 1,
    manageUrl: `https://github.com/settings/installations/${installationId}`,
    connectedAt: 1_791_970_000,
    ...overrides,
  };
}

/** Answers `GET /api/github` with `views` in turn, then with the last one again; `null` answers 404. */
function answer(...views: (GitHubView | null)[]) {
  let calls = 0;
  serverFetch.mockImplementation(async () => {
    const view = views[Math.min(calls++, views.length - 1)];
    return view === null ? new Response("Not Found", { status: 404 }) : Response.json(view);
  });
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <I18nProvider>
        <GitHubSettings active />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { client, container };
}

describe("GitHubSettings", () => {
  setUpApp();
  beforeEach(() => {
    vi.mocked(credentials).mockReturnValue(SIGNED_IN);
  });

  it("shows nothing on a server without the host, which answers 404", async () => {
    answer(null);
    const { client, container } = renderPanel();

    await waitFor(() => expect(client.getQueryCache().getAll().map((query) => query.state.status)).toEqual(["success"]));
    expect(serverFetch).toHaveBeenCalledWith("/api/github", { headers: SIGNED_IN });
    expect(container).toBeEmptyDOMElement();
  });

  it("asks for this server to be linked to toodo.dev while it is signed out", async () => {
    answer({ state: "signed-out" });
    renderPanel();

    const section = await screen.findByRole("region", { name: "GitHub" });
    expect(within(section).getByRole("heading", { name: "GitHub" })).toBeInTheDocument();
    expect(section).toHaveTextContent(
      "To connect GitHub, first link this server to your toodo.dev account: run toodo remote connect on the server's machine.",
    );
    expect(within(section).queryByRole("button")).toBeNull();
  });

  it("lists each connected GitHub account with the repositories it reaches and opens its settings on GitHub", async () => {
    vi.mocked(openUrl).mockResolvedValue();
    answer({
      state: "connected",
      installUrl: INSTALL_URL,
      installations: [
        installation(11, "dubu", { repositories: ["dubu/toodo", "dubu/herdr", "dubu/dori", "dubu/site"], repositoryCount: 5 }),
        installation(12, "dev-bokdong", { repositorySelection: "all", repositories: null, repositoryCount: null }),
        installation(13, "lab", { repositories: [], repositoryCount: 0 }),
        installation(14, "archive", { repositorySelection: null, repositories: null, repositoryCount: null }),
      ],
    });
    renderPanel();

    const items = within(await screen.findByRole("list", { name: "Connected GitHub accounts" })).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(within(items[0]).getByText("dubu")).toBeInTheDocument();
    expect(within(items[0]).getByText("5 repositories: dubu/toodo, dubu/herdr, dubu/dori and 2 more")).toBeInTheDocument();
    expect(within(items[1]).getByText("dev-bokdong")).toBeInTheDocument();
    expect(within(items[1]).getByText("All repositories")).toBeInTheDocument();
    expect(within(items[2]).getByText("lab")).toBeInTheDocument();
    expect(within(items[2]).getByText("No repositories")).toBeInTheDocument();
    expect(within(items[3]).getByText("archive")).toBeInTheDocument();
    expect(within(items[3]).getByText("Repositories unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Not connected.")).toBeNull();
    expect(screen.getByRole("button", { name: "Add another GitHub account" })).toBeInTheDocument();

    const manage = within(items[0]).getByRole("button", { name: "Manage on GitHub: dubu" });
    expect(manage).toHaveTextContent("Manage on GitHub");
    fireEvent.click(manage);

    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://github.com/settings/installations/11"));
  });

  it("opens the install page, says how to finish there, and checks again until the new account shows", async () => {
    vi.mocked(openUrl).mockResolvedValue();
    const none: GitHubView = { state: "connected", installUrl: INSTALL_URL, installations: [] };
    answer(none, none, { ...none, installations: [installation(21, "dubu")] });
    const { client } = renderPanel();

    expect(await screen.findByText("Not connected.")).toBeInTheDocument();
    expect(screen.queryByText(FINISH_NOTE)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Install on GitHub" }));

    const note = (await screen.findByText(FINISH_NOTE)).closest<HTMLElement>('[role="status"]');
    expect(note).not.toBeNull();
    expect(openUrl).toHaveBeenCalledWith(INSTALL_URL);

    // GitHub has not finished yet: the note stays.
    fireEvent.click(within(note!).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(serverFetch).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Not connected.")).toBeInTheDocument();
    expect(screen.getByText(FINISH_NOTE)).toBeInTheDocument();

    fireEvent.click(within(note!).getByRole("button", { name: "Check again" }));

    const list = await screen.findByRole("list", { name: "Connected GitHub accounts" });
    expect(serverFetch).toHaveBeenCalledTimes(3);
    expect(within(list).getByText("dubu")).toBeInTheDocument();
    expect(screen.queryByText(FINISH_NOTE)).toBeNull();
    expect(screen.getByRole("button", { name: "Add another GitHub account" })).toBeInTheDocument();
  });

  it("drops the note once an existing account's repositories change on GitHub", async () => {
    vi.mocked(openUrl).mockResolvedValue();
    const before: GitHubView = { state: "connected", installUrl: INSTALL_URL, installations: [installation(11, "dubu")] };
    const after: GitHubView = {
      ...before,
      installations: [installation(11, "dubu", { repositories: ["dubu/toodo", "dubu/herdr"], repositoryCount: 2 })],
    };
    answer(before, before, after);
    const { client } = renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Add another GitHub account" }));
    const note = (await screen.findByText(FINISH_NOTE)).closest<HTMLElement>('[role="status"]');
    expect(note).not.toBeNull();

    // The same account with the same repositories: the note stays.
    fireEvent.click(within(note!).getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(serverFetch).toHaveBeenCalledTimes(2);
    expect(screen.getByText(FINISH_NOTE)).toBeInTheDocument();

    fireEvent.click(within(note!).getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("2 repositories: dubu/toodo, dubu/herdr")).toBeInTheDocument();
    expect(serverFetch).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(FINISH_NOTE)).toBeNull();
  });

  it("says why the install page did not open and shows no note to finish there", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("No browser to open."));
    answer({ state: "connected", installUrl: INSTALL_URL, installations: [] });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Install on GitHub" }));

    expect(await screen.findByText("No browser to open.")).toBeInTheDocument();
    expect(screen.queryByText(FINISH_NOTE)).toBeNull();
  });

  it("says connecting GitHub is unavailable while toodo.dev has no install page", async () => {
    answer({ state: "connected", installUrl: null, installations: [] });
    renderPanel();

    expect(await screen.findByText("Connecting GitHub is unavailable right now.")).toBeInTheDocument();
    expect(screen.getByText("Not connected.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says why GitHub could not be read and asks again from Retry now", async () => {
    answer({ state: "signed-out" });
    serverFetch.mockResolvedValueOnce(Response.json({ code: "external", message: "toodo.dev did not answer." }, { status: 502 }));
    renderPanel();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("toodo.dev did not answer.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry now" }));

    expect(await screen.findByText(/first link this server to your toodo\.dev account/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(serverFetch).toHaveBeenCalledTimes(2);
  });
});
