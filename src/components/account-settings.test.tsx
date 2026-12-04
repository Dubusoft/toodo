// First, so its mocks of the bindings are in place before the panel imports them.
import { setUpApp } from "@/test/app";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccountSettings } from "@/components/account-settings";
import { I18nProvider } from "@/lib/i18n";
import { ACCOUNT_DELETE_URL, ACCOUNT_SERVER_URL } from "@/lib/remote-access";
import { openUrl } from "@/web/opener";
import { useRemoteAccess } from "@/web/remote-access";
import { leaveServer } from "@/web/server";

vi.mock("@/web/opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/web/remote-access", () => ({ useRemoteAccess: vi.fn() }));
vi.mock("@/web/server", async (original) => ({ ...(await original<typeof import("@/web/server")>()), leaveServer: vi.fn() }));

function renderPanel() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <AccountSettings />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("AccountSettings", () => {
  setUpApp();
  beforeEach(() => {
    vi.mocked(useRemoteAccess).mockReturnValue({ data: { state: "online", handle: "dubu", service: "https://toodo.dev" } } as ReturnType<typeof useRemoteAccess>);
    vi.mocked(openUrl).mockReset();
    vi.mocked(leaveServer).mockReset();
  });

  it("hands the server's disconnect to toodo.dev after a confirmation that keeps its data, then leaves the server here", async () => {
    vi.mocked(openUrl).mockResolvedValue();
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Disconnect server" }));
    const confirm = screen.getByRole("alertdialog", { name: "Disconnect this server?" });
    expect(confirm).toHaveTextContent("The server's tasks and data stay on that machine");
    expect(openUrl).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Open toodo.dev" }));

    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(openUrl).toHaveBeenCalledWith(ACCOUNT_SERVER_URL);
    expect(ACCOUNT_SERVER_URL).toBe("https://toodo.dev/account/#server");
    expect(leaveServer).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("keeps the server when toodo.dev could not be opened to disconnect it", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("No browser to open."));
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Disconnect server" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Open toodo.dev" }));

    expect(await screen.findByText("No browser to open.")).toBeInTheDocument();
    expect(leaveServer).not.toHaveBeenCalled();
  });

  it("names the signed-in toodo.dev account and opens its deletion page only after confirmation", async () => {
    vi.mocked(openUrl).mockResolvedValue();
    renderPanel();

    expect(screen.getByText("Signed in as dubu.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete toodo.dev account" }));
    const confirm = screen.getByRole("alertdialog", { name: "Delete your toodo.dev account?" });
    expect(openUrl).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Open toodo.dev" }));

    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(ACCOUNT_DELETE_URL));
    expect(ACCOUNT_DELETE_URL).toBe("https://toodo.dev/account/#delete");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("says why the account deletion page did not open", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("No browser to open."));
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Delete toodo.dev account" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Open toodo.dev" }));

    expect(await screen.findByText("No browser to open.")).toBeInTheDocument();
  });
});
