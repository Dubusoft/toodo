// First, so its mocks of the bindings are in place before the menu imports them.
import { mocked, setUpApp } from "@/test/app";
import { createRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "@/components/account-menu";
import { listDevices, revokeDevice, signOutOfAccount, type Device } from "@/web/devices";
import { useRemoteAccess } from "@/web/remote-access";
import { forgetToken } from "@/web/session";

const relay = vi.hoisted(() => ({ host: null as string | null }));

vi.mock("@/web/devices", () => ({ devicesKey: ["devices"], listDevices: vi.fn(), revokeDevice: vi.fn(), signOutOfAccount: vi.fn() }));
vi.mock("@/web/server", async (actual) => ({
  ...(await actual<typeof import("@/web/server")>()),
  get relayHost() {
    return relay.host;
  },
}));
vi.mock("@/web/remote-access", () => ({ useRemoteAccess: vi.fn() }));
vi.mock("@/web/session", async (actual) => ({ ...(await actual<typeof import("@/web/session")>()), forgetToken: vi.fn() }));

const laptop: Device = { id: 2, label: "Chrome on macOS", createdAt: 1_791_960_000, lastSeenAt: 1_791_971_000, revokedAt: null, expiresAt: null, scope: "full", current: true };

function renderMenu() {
  const onOpenSettings = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AccountMenu onOpenSettings={onOpenSettings} triggerRef={createRef()} />
    </QueryClientProvider>,
  );
  return onOpenSettings;
}

describe("AccountMenu", () => {
  setUpApp();
  beforeEach(() => {
    relay.host = null;
    vi.mocked(listDevices).mockResolvedValue([laptop]);
    vi.mocked(useRemoteAccess).mockReturnValue({ data: { state: "online", handle: "dubu", service: "https://toodo.dev" } } as ReturnType<typeof useRemoteAccess>);
  });

  it("shows the toodo.dev handle and this browser, and opens Settings and saves the language from its menu", async () => {
    mocked.setAppLanguage.mockResolvedValue("ko");
    const onOpenSettings = renderMenu();

    const account = await screen.findByRole("button", { name: "Account: dubu" });
    await waitFor(() => expect(account).toHaveTextContent("Chrome on macOS"));
    fireEvent.click(account);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Settings", "Language", "Usage", "Log out"]);

    const language = within(menu).getByRole("menuitem", { name: "Language" });
    await waitFor(() => expect(language).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.keyDown(language, { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Korean" }));
    await waitFor(() => expect(mocked.setAppLanguage).toHaveBeenCalledWith("ko"));

    fireEvent.click(account);
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("logs this browser out only after confirmation, revoking its device and forgetting its token", async () => {
    vi.mocked(revokeDevice).mockResolvedValue({ ...laptop, revokedAt: 1_791_972_000 });
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    const confirm = screen.getByRole("alertdialog", { name: "Log out of this browser?" });
    expect(revokeDevice).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(vi.mocked(revokeDevice).mock.calls[0][0]).toBe(2);
    expect(signOutOfAccount).not.toHaveBeenCalled();
  });

  it("in the app built for the relay, also ends the toodo.dev account session before revoking the device", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    const order: string[] = [];
    vi.mocked(signOutOfAccount).mockImplementation(async () => void order.push("account"));
    vi.mocked(revokeDevice).mockImplementation(async () => (order.push("device"), { ...laptop, revokedAt: 1_791_972_000 }));
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(order).toEqual(["account", "device"]);
  });

  it("stays signed in and says why when toodo.dev cannot end the account session", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    vi.mocked(signOutOfAccount).mockRejectedValue(new Error("The service could not complete the request. Try again."));
    renderMenu();

    fireEvent.click(await screen.findByRole("button", { name: "Account: dubu" }));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Log out" }));

    expect(await screen.findByText("The service could not complete the request. Try again.")).toBeInTheDocument();
    expect(revokeDevice).not.toHaveBeenCalled();
    expect(forgetToken).not.toHaveBeenCalled();
  });
});
