import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DevicesPanel, DevicesStatus } from "@/components/devices-panel";
import { listDevices, registerDevice, revokeDevice, showPairingCode, type Device } from "@/web/devices";
import { getToken } from "@/web/session";

vi.mock("@/web/devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/devices")>()),
  listDevices: vi.fn(),
  registerDevice: vi.fn(),
  revokeDevice: vi.fn(),
  showPairingCode: vi.fn(),
  guessDeviceLabel: () => "Chrome on Linux",
}));

const phone: Device = { id: 1, label: "Phone", createdAt: 1_791_970_000, lastSeenAt: 1_791_970_205, revokedAt: null, expiresAt: null, scope: "full", current: false };
const laptop: Device = { id: 2, label: "Laptop", createdAt: 1_791_960_000, lastSeenAt: 1_791_971_000, revokedAt: null, expiresAt: null, scope: "full", current: true };
const tablet: Device = { id: 3, label: "Tablet", createdAt: 1_791_900_000, lastSeenAt: 1_791_900_000, revokedAt: 1_791_950_000, expiresAt: null, scope: "full", current: false };

function renderPanel() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <DevicesStatus />
      <DevicesPanel />
    </QueryClientProvider>,
  );
}

describe("DevicesPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(listDevices).mockResolvedValue([laptop, phone, tablet]);
  });

  it("lists devices with this one marked and revoked ones without a revoke button", async () => {
    renderPanel();

    const list = await screen.findByRole("list", { name: "Signed-in devices" });
    expect(within(list).getByRole("listitem", { name: "Device Laptop" })).toHaveTextContent("(this device)");
    expect(within(list).getByRole("listitem", { name: "Device Phone" })).toHaveTextContent("Last seen");
    const revoked = within(list).getByRole("listitem", { name: "Device Tablet" });
    expect(revoked).toHaveTextContent("Revoked");
    expect(within(revoked).queryByRole("button")).toBeNull();
    expect(screen.getByText("2 signed in")).toBeInTheDocument();
  });

  it("revokes a device only after confirmation and refetches the list", async () => {
    vi.mocked(revokeDevice).mockResolvedValue({ ...phone, revokedAt: 1_791_972_000 });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Revoke Phone" }));
    const dialog = screen.getByRole("alertdialog", { name: "Confirm revoke of Phone" });
    expect(revokeDevice).not.toHaveBeenCalled();
    vi.mocked(listDevices).mockResolvedValue([laptop, { ...phone, revokedAt: 1_791_972_000 }, tablet]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));

    await waitFor(() => expect(screen.getByRole("listitem", { name: "Device Phone" })).toHaveTextContent("Revoked"));
    expect(screen.getByText("1 signed in")).toBeInTheDocument();
    expect(vi.mocked(revokeDevice).mock.calls[0][0]).toBe(1);
  });

  it("names this browser's device", async () => {
    renderPanel();

    const group = await screen.findByRole("group", { name: "This browser" });
    expect(group).toHaveTextContent("This browser: Laptop");
    expect(within(group).queryByRole("button")).toBeNull();
  });

  it("registers a browser signed in with the shared token and keeps its new token", async () => {
    vi.mocked(listDevices).mockResolvedValue([phone]);
    vi.mocked(registerDevice).mockResolvedValue("device-token");
    renderPanel();

    const group = await screen.findByRole("group", { name: "This browser" });
    expect(group).toHaveTextContent("This browser: temporary sign-in with the server's access token");
    expect(screen.getByText("2 signed in")).toBeInTheDocument();
    vi.mocked(listDevices).mockResolvedValue([phone, { ...laptop, label: "Chrome on Linux" }]);
    fireEvent.click(within(group).getByRole("button", { name: "Register this browser" }));

    await waitFor(() => expect(group).toHaveTextContent("This browser: Chrome on Linux"));
    expect(vi.mocked(registerDevice).mock.calls[0][0]).toBe("Chrome on Linux");
    expect(getToken()).toBe("device-token");
    expect(screen.getByText("2 signed in")).toBeInTheDocument();
  });

  it("counts a browser signed in with the shared token when no device is registered", async () => {
    vi.mocked(listDevices).mockResolvedValue([tablet]);
    renderPanel();

    expect(await screen.findByText("1 signed in")).toBeInTheDocument();
  });

  it("warns that revoking this device signs this browser out", async () => {
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Revoke Laptop" }));

    expect(screen.getByRole("alertdialog", { name: "Confirm revoke of Laptop" })).toHaveTextContent(
      "This browser signs out",
    );
  });

  it("shows a pairing code with a QR code of the public address, and refetches the devices when done", async () => {
    vi.mocked(showPairingCode).mockResolvedValue({ code: "7K2M-9QXD-4TRB", expiresAt: 1_791_972_300, publicUrl: "https://toodo.example" });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Pair a phone" }));
    const shown = await screen.findByRole("group", { name: "Pairing code" });
    expect(within(shown).getByText("7K2M-9QXD-4TRB")).toBeInTheDocument();
    expect(within(shown).getByRole("img", { name: "QR code that signs a phone in" }).querySelector("svg")).not.toBeNull();
    const fetched = vi.mocked(listDevices).mock.calls.length;
    fireEvent.click(within(shown).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(vi.mocked(listDevices).mock.calls.length).toBeGreaterThan(fetched));
    expect(screen.queryByRole("group", { name: "Pairing code" })).toBeNull();
  });

  it("shows only the code when the page is open on loopback and no public address is set", async () => {
    vi.mocked(showPairingCode).mockResolvedValue({ code: "7K2M-9QXD-4TRB", expiresAt: 1_791_972_300, publicUrl: null });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Pair a phone" }));
    const shown = await screen.findByRole("group", { name: "Pairing code" });
    expect(within(shown).queryByRole("img")).toBeNull();
    expect(shown).toHaveTextContent("cannot reach");
  });
});
