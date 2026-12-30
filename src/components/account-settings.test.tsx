// First, so its mocks of the bindings are in place before the panel imports them.
import { setUpApp } from "@/test/app";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccountSettings } from "@/components/account-settings";
import { I18nProvider } from "@/lib/i18n";
import { ACCOUNT_DELETE_URL, ACCOUNT_SERVER_URL, ACCOUNT_URL } from "@/lib/remote-access";
import { signOutThisDevice } from "@/web/devices";
import { openUrl } from "@/web/opener";
import { useRemoteAccess } from "@/web/remote-access";
import { leaveServer } from "@/web/server";
import { forgetToken } from "@/web/session";

vi.mock("@/web/devices", () => ({ signOutThisDevice: vi.fn() }));
vi.mock("@/web/opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/web/remote-access", () => ({ useRemoteAccess: vi.fn() }));
vi.mock("@/web/server", async (original) => ({ ...(await original<typeof import("@/web/server")>()), leaveServer: vi.fn() }));
vi.mock("@/web/session", async (original) => ({ ...(await original<typeof import("@/web/session")>()), forgetToken: vi.fn() }));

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
    vi.mocked(signOutThisDevice).mockReset();
    vi.mocked(forgetToken).mockReset();
  });

  function openAdvanced() {
    fireEvent.click(screen.getByText("Advanced"));
  }


  it("opens the account page on toodo.dev from the manage button and keeps the risky actions collapsed", async () => {
    vi.mocked(openUrl).mockResolvedValue();
    renderPanel();

    expect(screen.getByText("Advanced").closest("details")).not.toHaveAttribute("open");
    fireEvent.click(screen.getByRole("button", { name: "Manage account on toodo.dev" }));

    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(ACCOUNT_URL));
    expect(ACCOUNT_URL).toBe("https://toodo.dev/account/");
  });

  it("signs this device out from a button outside Advanced, only after confirmation", async () => {
    vi.mocked(signOutThisDevice).mockResolvedValue();
    renderPanel();

    const button = screen.getByRole("button", { name: "Sign out of this device" });
    expect(button.closest("details")).toBeNull();
    fireEvent.click(button);
    const confirm = screen.getByRole("alertdialog", { name: "Log out of this browser?" });
    expect(signOutThisDevice).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Sign out of this device" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(signOutThisDevice).toHaveBeenCalledOnce();
  });

  it("says why the account page did not open", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("No browser to open."));
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Manage account on toodo.dev" }));

    expect(await screen.findByText("No browser to open.")).toBeInTheDocument();
  });

  it("opens the server's disconnect page after a confirmation without leaving the server until the owner says it is done", async () => {
    vi.mocked(openUrl).mockResolvedValue();
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    renderPanel();

    openAdvanced();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect server" }));
    const confirm = screen.getByRole("alertdialog", { name: "Disconnect this server?" });
    expect(confirm).toHaveTextContent("runners that work for it");
    expect(confirm).toHaveTextContent("this app returns to its first screen");
    expect(confirm).toHaveTextContent("The server's tasks and data stay on that machine");
    expect(openUrl).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Open toodo.dev" }));

    const note = (await screen.findByText("Finish disconnecting the server on toodo.dev. When it is done, return this app to its first screen.")).closest('[role="status"]');
    expect(note).not.toBeNull();
    expect(openUrl).toHaveBeenCalledWith(ACCOUNT_SERVER_URL);
    expect(ACCOUNT_SERVER_URL).toBe("https://toodo.dev/account/#server");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(leaveServer).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "I disconnected it - go to first screen" }));
    expect(leaveServer).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("keeps the server and shows no finish button when toodo.dev could not be opened to disconnect it", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("No browser to open."));
    renderPanel();

    openAdvanced();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect server" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Open toodo.dev" }));

    expect(await screen.findByText("No browser to open.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "I disconnected it - go to first screen" })).toBeNull();
    expect(leaveServer).not.toHaveBeenCalled();
  });

  it("names the signed-in toodo.dev account and opens its deletion page only after confirmation", async () => {
    vi.mocked(openUrl).mockResolvedValue();
    renderPanel();

    expect(screen.getByText("This app is signed in with the toodo.dev account dubu.")).toBeInTheDocument();
    openAdvanced();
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

    openAdvanced();
    fireEvent.click(screen.getByRole("button", { name: "Delete toodo.dev account" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Open toodo.dev" }));

    expect(await screen.findByText("No browser to open.")).toBeInTheDocument();
  });
});
