import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsPanel } from "@/components/notifications-panel";
import { enablePush, getPushState, pushSupport, saveSettings, sendTest, type PushState } from "@/web/push";

vi.mock("@/web/push", () => ({
  pushSupport: vi.fn(),
  getPushState: vi.fn(),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
  saveSettings: vi.fn(),
  sendTest: vi.fn(),
}));

const settings = { important: true, messages: true, started: false, completion: true, finished: false };
const subscription = { endpoint: "https://push.example/a", settings, lastFailure: null };
const off: PushState = { publicKey: "BP8A-_w", device: true, permission: "default", subscription: null };
const on: PushState = { ...off, permission: "granted", subscription };

function renderPanel() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NotificationsPanel />
    </QueryClientProvider>,
  );
}

describe("NotificationsPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(pushSupport).mockReturnValue("supported");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks for permission within the click and then shows the settings", async () => {
    const requestPermission = vi.fn(async (): Promise<NotificationPermission> => "granted");
    vi.stubGlobal("Notification", { requestPermission });
    vi.mocked(getPushState).mockResolvedValue(off);
    vi.mocked(enablePush).mockResolvedValue(subscription);
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Enable notifications on this device" }));

    expect(requestPermission).toHaveBeenCalledOnce();
    await waitFor(() => expect(enablePush).toHaveBeenCalledOnce());
    const [permission, state] = vi.mocked(enablePush).mock.calls[0];
    await expect(permission).resolves.toBe("granted");
    expect(state).toEqual(off);
    expect(screen.queryByText(/not registered as a device yet/)).not.toBeInTheDocument();
    const chat = await screen.findByRole("group", { name: "Chat" });
    expect(within(chat).getByRole("checkbox", { name: /Important messages/ })).toBeChecked();
    expect(within(chat).getByRole("checkbox", { name: /All chat messages/ })).toBeChecked();
    const tasks = screen.getByRole("group", { name: "Tasks" });
    expect(within(tasks).getByRole("checkbox", { name: /Task started/ })).not.toBeChecked();
    expect(within(tasks).getByRole("checkbox", { name: /Task awaiting completion/ })).toBeChecked();
    expect(within(tasks).getByRole("checkbox", { name: /Task finished/ })).not.toBeChecked();
    expect(screen.getAllByRole("checkbox")).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Disable notifications on this device" })).toBeInTheDocument();
  });

  it("saves a setting as soon as its box changes", async () => {
    vi.mocked(getPushState).mockResolvedValue(on);
    vi.mocked(saveSettings).mockResolvedValue({ ...subscription, settings: { ...settings, completion: false } });
    renderPanel();

    fireEvent.click(await screen.findByRole("checkbox", { name: /Task awaiting completion/ }));

    await waitFor(() => expect(saveSettings).toHaveBeenCalledOnce());
    expect(vi.mocked(saveSettings).mock.calls[0][0]).toEqual({ ...settings, completion: false });
    expect(screen.getByRole("checkbox", { name: /Task awaiting completion/ })).not.toBeChecked();
  });

  it("shows why the server refused to turn notifications on", async () => {
    vi.stubGlobal("Notification", { requestPermission: async () => "granted" });
    vi.mocked(getPushState).mockResolvedValue(off);
    vi.mocked(enablePush).mockRejectedValue(new Error("the push service refused it"));
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Enable notifications on this device" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("the push service refused it");
  });

  it("tells a browser that is not a device what turning notifications on does, and says what to do when it is refused", async () => {
    vi.stubGlobal("Notification", { requestPermission: async () => "granted" });
    vi.mocked(getPushState).mockResolvedValue({ ...off, device: false });
    vi.mocked(enablePush).mockRejectedValue(
      new Error(
        "notifications belong to a device, and this browser is signed in without one (with the shared web token or Cloudflare Access); turn notifications on again to register it as a device, or register it under Settings > Devices & sign-in",
      ),
    );
    renderPanel();

    expect(await screen.findByText(/not registered as a device yet/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Enable notifications on this device" }));

    await waitFor(() => expect(enablePush).toHaveBeenCalledOnce());
    expect(vi.mocked(enablePush).mock.calls[0][1]).toEqual({ ...off, device: false });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Notifications belong to a device, and this browser is signed in without one. Turn notifications on again",
    );
  });

  it("confirms a test notification the server sent", async () => {
    vi.mocked(getPushState).mockResolvedValue(on);
    vi.mocked(sendTest).mockResolvedValue();
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: "Send test notification" }));

    // Astryx buttons carry empty live regions of their own, so the notice is found by its text.
    expect(await screen.findByText("Test notification sent.")).toHaveAttribute("role", "status");
  });

  it("shows the last delivery failure and refreshes it after a test notification", async () => {
    const failure = { message: "the push service refused the notification (403): nope", at: 1_700_000_000 };
    vi.mocked(getPushState)
      .mockResolvedValueOnce({ ...on, subscription: { ...subscription, lastFailure: failure } })
      .mockResolvedValue(on);
    vi.mocked(sendTest).mockResolvedValue();
    renderPanel();

    const note = await screen.findByRole("note", { name: "Last delivery failure" });
    expect(note).toHaveTextContent("The push service refused the notification (403): nope");
    expect(note).toHaveTextContent("Send a test notification to check again");

    fireEvent.click(screen.getByRole("button", { name: "Send test notification" }));

    await waitFor(() => expect(screen.queryByRole("note", { name: "Last delivery failure" })).not.toBeInTheDocument());
    expect(getPushState).toHaveBeenCalledTimes(2);
  });

  it("points to the browser settings when notifications are blocked", async () => {
    vi.mocked(getPushState).mockResolvedValue({ ...off, permission: "denied" });
    renderPanel();

    expect(await screen.findByText(/blocked for Toodo in the browser settings/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable notifications on this device" })).not.toBeInTheDocument();
  });

  it("asks to add Toodo to the Home Screen where only installed apps get pushes", () => {
    vi.mocked(pushSupport).mockReturnValue("needs-install");
    renderPanel();

    expect(screen.getByText(/Add Toodo to the Home Screen/)).toBeInTheDocument();
    expect(getPushState).not.toHaveBeenCalled();
  });
});
