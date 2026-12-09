import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DevicesPanel, DevicesStatus } from "@/components/devices-panel";
import { I18nProvider } from "@/lib/i18n";
import { listDevices, passwordSignInState, revokeDevice, signOutThisDevice, type Device } from "@/web/devices";
import { forgetToken } from "@/web/session";

vi.mock("@/web/devices", async (actual) => ({
  localizeDeviceLabel: (await actual<typeof import("@/web/devices")>()).localizeDeviceLabel,
  listDevices: vi.fn(),
  passwordSignInState: vi.fn(),
  revokeDevice: vi.fn(),
  signOutThisDevice: vi.fn(),
}));
const relayed = vi.hoisted(() => ({ host: null as string | null }));
vi.mock("@/web/server", async (actual) => ({
  ...(await actual<typeof import("@/web/server")>()),
  get relayHost() {
    return relayed.host;
  },
}));
vi.mock("@/components/account-settings", () => ({ AccountSettings: () => <p>Account block</p> }));
vi.mock("@/web/session", async (actual) => ({ ...(await actual<typeof import("@/web/session")>()), forgetToken: vi.fn() }));

const phone: Device = { id: 1, label: "Phone", createdAt: 1_791_970_000, lastSeenAt: 1_791_970_205, revokedAt: null, expiresAt: null, scope: "full", current: false };
const laptop: Device = { id: 2, label: "Laptop", createdAt: 1_791_960_000, lastSeenAt: 1_791_971_000, revokedAt: null, expiresAt: null, scope: "full", current: true };
const tablet: Device = { id: 3, label: "Tablet", createdAt: 1_791_900_000, lastSeenAt: 1_791_900_000, revokedAt: 1_791_950_000, expiresAt: null, scope: "full", current: false };
const desktop: Device = { id: 4, label: "Desktop", createdAt: 1_791_800_000, lastSeenAt: 1_791_850_000, revokedAt: null, expiresAt: 1_791_940_000, scope: "full", current: false };

function renderPanel(active = false) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DevicesStatus />
      <DevicesPanel active={active} />
    </QueryClientProvider>,
  );
}

/** The names of the device rows in `list`, in order. */
function deviceNames(list: HTMLElement) {
  return within(list).getAllByRole("listitem").map((row) => row.getAttribute("aria-label"));
}

describe("DevicesPanel", () => {
  it("shows a default device name in the language shown and keeps a typed name", async () => {
    const korean: Device = { ...phone, id: 5, label: "Windows\uC758 Chrome" };
    const typed: Device = { ...tablet, id: 6, label: "My laptop", revokedAt: null };
    vi.mocked(listDevices).mockResolvedValue([korean, typed]);
    vi.mocked(passwordSignInState).mockResolvedValue({ enabled: false, available: true });
    renderPanel();
    const list = await screen.findByRole("list", { name: "Signed-in devices" });
    expect(deviceNames(list)).toEqual(["Device Chrome on Windows", "Device My laptop"]);
    cleanup();

    localStorage.setItem("toodo-locale", "ko");
    try {
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <I18nProvider>
            <DevicesPanel />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => expect(screen.getAllByRole("listitem").map((row) => row.getAttribute("aria-label"))).toHaveLength(2));
      const rows = screen.getAllByRole("listitem").map((row) => row.textContent ?? "");
      expect(rows[0]).toContain("Windows\uC758 Chrome");
      expect(rows[1]).toContain("My laptop");
    } finally {
      localStorage.removeItem("toodo-locale");
    }
  });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(listDevices).mockResolvedValue([laptop, phone, tablet]);
    vi.mocked(passwordSignInState).mockResolvedValue({ enabled: false, available: true });
  });

  it("lists signed-in devices with this one marked and folds revoked and expired ones into a closed group", async () => {
    vi.mocked(listDevices).mockResolvedValue([laptop, phone, tablet, desktop]);
    renderPanel();

    const list = await screen.findByRole("list", { name: "Signed-in devices" });
    expect(deviceNames(list)).toEqual(["Device Laptop", "Device Phone"]);
    expect(list.closest("details")).toBeNull();
    expect(within(list).getByRole("listitem", { name: "Device Laptop" })).toHaveTextContent("This device");
    expect(within(list).getByRole("listitem", { name: "Device Phone" })).toHaveTextContent("Last seen");
    expect(screen.getByText("2 devices")).toBeInTheDocument();

    const signedOut = screen.getByRole("list", { name: "Signed-out devices" });
    const group = signedOut.closest("details");
    expect(group).not.toHaveAttribute("open");
    expect(group).toContainElement(screen.getByText("Signed out (2)"));
    expect(deviceNames(signedOut)).toEqual(["Device Tablet", "Device Desktop"]);
    const revoked = within(signedOut).getByRole("listitem", { name: "Device Tablet" });
    expect(revoked).not.toBeVisible();
    expect(revoked).toHaveTextContent("Signed out");
    expect(within(revoked).queryByRole("button")).toBeNull();
    const expired = within(signedOut).getByRole("listitem", { name: "Device Desktop" });
    expect(expired).toHaveTextContent("expired");
    expect(within(expired).getByRole("button", { name: "Sign out Desktop" })).toBeInTheDocument();
  });

  it("shows the expiry only when the sign-in expires within 7 days", async () => {
    const now = Math.floor(Date.now() / 1000);
    const soon: Device = { ...phone, id: 7, label: "Soon", expiresAt: now + 3 * 86_400 };
    const later: Device = { ...phone, id: 8, label: "Later", expiresAt: now + 30 * 86_400 };
    vi.mocked(listDevices).mockResolvedValue([laptop, soon, later]);
    renderPanel();

    const list = await screen.findByRole("list", { name: "Signed-in devices" });
    expect(within(list).getByRole("listitem", { name: "Device Laptop" })).not.toHaveTextContent(/expires|never/);
    expect(within(list).getByRole("listitem", { name: "Device Soon" })).toHaveTextContent("expires");
    expect(within(list).getByRole("listitem", { name: "Device Later" })).not.toHaveTextContent("expires");
  });

  it("revokes a device only after confirmation and refetches the list", async () => {
    vi.mocked(revokeDevice).mockResolvedValue({ ...phone, revokedAt: 1_791_972_000 });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Sign out Phone" }));
    const dialog = screen.getByRole("alertdialog", { name: "Confirm sign-out of Phone" });
    expect(revokeDevice).not.toHaveBeenCalled();
    vi.mocked(listDevices).mockResolvedValue([laptop, { ...phone, revokedAt: 1_791_972_000 }, tablet]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out" }));

    await waitFor(() => expect(screen.getByText("Signed out (2)")).toBeInTheDocument());
    const signedOut = screen.getByRole("list", { name: "Signed-out devices" });
    expect(within(signedOut).getByRole("listitem", { name: "Device Phone" })).toHaveTextContent("Signed out");
    expect(screen.getByText("1 device")).toBeInTheDocument();
    expect(vi.mocked(revokeDevice).mock.calls[0][0]).toBe(1);
  });

  it("signs out this device with the shared sign-out flow and forgets the token, without revoking it by id", async () => {
    vi.mocked(signOutThisDevice).mockResolvedValue();
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Sign out Laptop" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Confirm sign-out of Laptop" })).getByRole("button", { name: "Sign out" }));

    await waitFor(() => expect(forgetToken).toHaveBeenCalled());
    expect(signOutThisDevice).toHaveBeenCalledOnce();
    expect(revokeDevice).not.toHaveBeenCalled();
  });

  it("leaves this device's Sign out to the account block when it is shown, and keeps the other rows' Sign out", async () => {
    relayed.host = "toodo.dev";
    try {
      renderPanel();
      expect(await screen.findByText("Account block")).toBeTruthy();
      await screen.findByRole("button", { name: "Sign out Phone" });
      expect(screen.queryByRole("button", { name: "Sign out Laptop" })).toBeNull();
    } finally {
      relayed.host = null;
    }
  });

  it("has no This browser box and keeps the admin instructions in a closed disclosure", async () => {
    renderPanel();

    await screen.findByRole("list", { name: "Signed-in devices" });
    expect(screen.queryByRole("group", { name: "This browser" })).toBeNull();
    expect(screen.queryByText(/This browser:/)).toBeNull();
    const help = screen.getByText(/run the command its sign-in screen shows on the server's machine/);
    const details = help.closest("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    expect(details).toContainElement(screen.getByText("For server admins"));
  });

  it("counts no signed-in devices when the only listed device was revoked", async () => {
    vi.mocked(listDevices).mockResolvedValue([tablet]);
    renderPanel();

    expect(await screen.findByText("0 devices")).toBeInTheDocument();
  });

  it("counts same-label sign-ins as one device and folds earlier ones under the newest", async () => {
    const older: Device = { ...phone, id: 5, createdAt: 1_791_000_000, lastSeenAt: 1_791_100_000 };
    const oldest: Device = { ...phone, id: 6, createdAt: 1_790_000_000, lastSeenAt: 1_791_200_000 };
    vi.mocked(listDevices).mockResolvedValue([older, laptop, phone, oldest]);
    renderPanel();

    const list = await screen.findByRole("list", { name: "Signed-in devices" });
    expect(screen.getByText("2 devices")).toBeInTheDocument();
    expect(Array.from(list.children).map((row) => row.getAttribute("aria-label"))).toEqual(["Device Phone", "Device Laptop"]);

    const earlier = within(list).getByRole("list", { name: "Earlier sign-ins of Phone" });
    const group = earlier.closest("details");
    expect(group).not.toHaveAttribute("open");
    expect(group).toContainElement(screen.getByText("2 earlier sign-ins"));
    expect(group?.closest("li")).toHaveAttribute("aria-label", "Device Phone");
    expect(Array.from(earlier.children).map((row) => row.getAttribute("data-revoked"))).toEqual(["false", "false"]);
    expect(within(earlier).getAllByRole("button", { name: "Sign out Phone", hidden: true })).toHaveLength(2);
  });

  it("shows no signed-out group while every device is signed in", async () => {
    vi.mocked(listDevices).mockResolvedValue([laptop, phone]);
    renderPanel();

    expect(deviceNames(await screen.findByRole("list", { name: "Signed-in devices" }))).toEqual(["Device Laptop", "Device Phone"]);
    expect(screen.queryByRole("list", { name: "Signed-out devices" })).toBeNull();
    expect(screen.queryByText(/^Signed out \(/)).toBeNull();
  });

  it("warns that signing out this device means signing in again, with the command in a closed details", async () => {
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Sign out Laptop" }));

    const dialog = screen.getByRole("alertdialog", { name: "Confirm sign-out of Laptop" });
    expect(dialog).toHaveTextContent("If you sign out this device, you'll need to sign in again.");
    const help = within(dialog).getByText("How to sign in again").closest("details");
    expect(help).not.toHaveAttribute("open");
    expect(help).toHaveTextContent("run the command this device's sign-in screen shows");
  });

  it("tells how to sign in another browser by command", async () => {
    renderPanel();

    expect(await screen.findByText(/run the command its sign-in screen shows on the server's machine/)).toBeInTheDocument();
  });

  it("says while shown whether password sign-in is on and how to turn it on or off", async () => {
    renderPanel();
    await screen.findByRole("list", { name: "Signed-in devices" });
    expect(passwordSignInState).not.toHaveBeenCalled();
    cleanup();

    renderPanel(true);
    expect(await screen.findByText(/sign in with a password instead/)).toHaveTextContent(/run toodo password there/);
    cleanup();

    vi.mocked(passwordSignInState).mockResolvedValue({ enabled: true, available: true });
    renderPanel(true);
    expect(await screen.findByText(/Password sign-in is on/)).toBeInTheDocument();
  });
});
