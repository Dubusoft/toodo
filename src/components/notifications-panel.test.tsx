import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsPanel } from "@/components/notifications-panel";
import { forgetToken } from "@/web/session";
import { PushSetupError, disablePush, enablePush, getPushState, pushSupport, saveSettings, sendTest, type PushState } from "@/web/push";

vi.mock("@/web/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/session")>()),
  forgetToken: vi.fn(),
}));

const runtime = vi.hoisted(() => ({ kind: "web" }));

vi.mock("@/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform")>()),
  platform: runtime,
}));

vi.mock("@/web/push", async (importOriginal) => ({
  // The real one, so the click still asks the browser for permission.
  PushSetupError: (await importOriginal<typeof import("@/web/push")>()).PushSetupError,
  askPermission: (await importOriginal<typeof import("@/web/push")>()).askPermission,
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
    runtime.kind = "web";
  });

  it("promises notifications while Toodo is closed only where the server pushes them", async () => {
    vi.mocked(getPushState).mockResolvedValue(off);
    renderPanel();

    expect(screen.getByText("Alerts reach this device even while Toodo is closed.")).toBeInTheDocument();
    await screen.findByRole("switch", { name: "Receive notifications on this device" });
  });

  it("tells the desktop app that alerts show while it runs", async () => {
    runtime.kind = "tauri";
    vi.mocked(getPushState).mockResolvedValue({ ...off, publicKey: "" });
    renderPanel();

    expect(screen.getByText("Alerts show on this computer while the Toodo app is running.")).toBeInTheDocument();
    expect(screen.queryByText(/even while Toodo is closed/)).not.toBeInTheDocument();
    await screen.findByRole("switch", { name: "Receive notifications on this device" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows one plain sentence for a setup failure and the cause only under Details", async () => {
    vi.stubGlobal("Notification", { requestPermission: vi.fn(async (): Promise<NotificationPermission> => "granted") });
    vi.mocked(getPushState).mockResolvedValue(off);
    vi.mocked(enablePush).mockRejectedValue(
      new PushSetupError("Notifications could not be set up. Reload and try again.", "This page has no service worker."),
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("switch", { name: "Receive notifications on this device" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Notifications could not be set up. Reload and try again.");
    expect(alert).not.toHaveTextContent("service worker");
    const details = screen.getByText("Details").closest("details")!;
    expect(details).toHaveTextContent("This page has no service worker.");
  });

  it("replaces a browser subscribe failure with a plain sentence and keeps the raw text under Details", async () => {
    vi.stubGlobal("Notification", { requestPermission: vi.fn(async (): Promise<NotificationPermission> => "granted") });
    vi.mocked(getPushState).mockResolvedValue(off);
    vi.mocked(enablePush).mockRejectedValue(new DOMException("Registration failed - permission denied", "AbortError"));
    renderPanel();

    fireEvent.click(await screen.findByRole("switch", { name: "Receive notifications on this device" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Notifications could not be turned on. Check this browser's notification permission and try again.");
    expect(screen.getAllByText(/Registration failed/)).toHaveLength(1);
    const details = screen.getByText("Details").closest("details")!;
    expect(details).toHaveTextContent("Registration failed - permission denied");
  });

  it("asks for permission within the click and then shows the settings", async () => {
    const requestPermission = vi.fn(async (): Promise<NotificationPermission> => "granted");
    vi.stubGlobal("Notification", { requestPermission });
    vi.mocked(getPushState).mockResolvedValue(off);
    vi.mocked(enablePush).mockResolvedValue(subscription);
    renderPanel();

    fireEvent.click(await screen.findByRole("switch", { name: "Receive notifications on this device" }));

    expect(requestPermission).toHaveBeenCalledOnce();
    await waitFor(() => expect(enablePush).toHaveBeenCalledOnce());
    const [permission, publicKey] = vi.mocked(enablePush).mock.calls[0];
    await expect(permission).resolves.toBe("granted");
    expect(publicKey).toBe(off.publicKey);
    const chat = await screen.findByRole("radiogroup", { name: "Chat" });
    expect(within(chat).getByRole("radio", { name: /^All/ })).toBeChecked();
    expect(within(chat).getByRole("radio", { name: /Important only/ })).not.toBeChecked();
    expect(within(chat).getByRole("radio", { name: /Off/ })).not.toBeChecked();
    fireEvent.click(screen.getByText("More options"));
    const tasks = screen.getByRole("group", { name: "Tasks" });
    expect(within(tasks).getByRole("checkbox", { name: /Task started/ })).not.toBeChecked();
    expect(within(tasks).getByRole("checkbox", { name: /Task awaiting completion/ })).toBeChecked();
    expect(within(tasks).getByRole("checkbox", { name: /Task finished/ })).not.toBeChecked();
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(screen.getByRole("switch", { name: "Receive notifications on this device" })).toBeChecked();
  });

  it("saves a setting as soon as its box changes", async () => {
    vi.mocked(getPushState).mockResolvedValue(on);
    vi.mocked(saveSettings).mockResolvedValue({ ...subscription, settings: { ...settings, completion: false } });
    renderPanel();

    fireEvent.click(await screen.findByText("More options"));
    fireEvent.click(screen.getByRole("checkbox", { name: /Task awaiting completion/ }));

    await waitFor(() => expect(saveSettings).toHaveBeenCalledOnce());
    expect(vi.mocked(saveSettings).mock.calls[0][0]).toEqual({ ...settings, completion: false });
    expect(screen.getByRole("checkbox", { name: /Task awaiting completion/ })).not.toBeChecked();
  });

  it("saves the chat choice as soon as it changes", async () => {
    vi.mocked(getPushState).mockResolvedValue(on);
    vi.mocked(saveSettings).mockResolvedValue({ ...subscription, settings: { ...settings, messages: false } });
    renderPanel();

    fireEvent.click(await screen.findByRole("radio", { name: /Important only/ }));

    await waitFor(() => expect(saveSettings).toHaveBeenCalledOnce());
    expect(vi.mocked(saveSettings).mock.calls[0][0]).toEqual({ ...settings, messages: false, important: true });
    expect(screen.getByRole("radio", { name: /Important only/ })).toBeChecked();
  });

  it("shows why the server refused to turn notifications on", async () => {
    vi.stubGlobal("Notification", { requestPermission: async () => "granted" });
    vi.mocked(getPushState).mockResolvedValue(off);
    vi.mocked(enablePush).mockRejectedValue(new Error("the push service refused it"));
    renderPanel();

    fireEvent.click(await screen.findByRole("switch", { name: "Receive notifications on this device" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("the push service refused it");
  });

  it("does not offer to enable notifications without a device token", async () => {
    vi.mocked(getPushState).mockResolvedValue({ ...off, device: false });
    renderPanel();

    expect(await screen.findByText(/signed in without a device of its own.*Sign in again to register it as a device/i)).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));

    expect(forgetToken).toHaveBeenCalledOnce();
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

    expect(await screen.findByText(/Click the lock icon at the left of the address bar/)).toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: "Receive notifications on this device" });
    expect(toggle).not.toBeChecked();
    // Astryx keeps a disabled switch focusable and marks it with aria-disabled.
    expect(toggle).toHaveAttribute("aria-disabled", "true");
  });

  it("points to the system settings where there is no address bar", async () => {
    runtime.kind = "tauri";
    vi.mocked(getPushState).mockResolvedValue({ ...off, permission: "denied" });
    renderPanel();

    expect(await screen.findByText(/blocked for Toodo in the browser settings/)).toBeInTheDocument();
    expect(screen.queryByText(/lock icon/)).not.toBeInTheDocument();
  });

  it("turns notifications off when the switch is unchecked", async () => {
    vi.mocked(getPushState).mockResolvedValue(on);
    vi.mocked(disablePush).mockResolvedValue();
    renderPanel();

    fireEvent.click(await screen.findByRole("switch", { name: "Receive notifications on this device" }));

    await waitFor(() => expect(disablePush).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("switch")).not.toBeChecked());
  });

  it("asks to add Toodo to the Home Screen where only installed apps get pushes", () => {
    vi.mocked(pushSupport).mockReturnValue("needs-install");
    renderPanel();

    expect(screen.getByText(/Add Toodo to the Home Screen/)).toBeInTheDocument();
    expect(getPushState).not.toHaveBeenCalled();
  });
});
