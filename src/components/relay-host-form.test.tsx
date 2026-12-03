import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayHostForm } from "@/components/relay-host-form";
import type { RemoteAccessView, RemoteOp } from "@/lib/remote-access";
import { en } from "@/locales/en";
import type { DesktopServerStatus } from "@/platform";

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/web/opener", () => ({ openUrl }));

/** The runtime `@/platform` reports: the web, unless a test puts the app in a native shell, whose links open here. */
const shell = vi.hoisted(() => ({
  kind: "web" as "web" | "tauri" | "capacitor",
  openUrl: vi.fn(async (_url: string) => {}),
  status: vi.fn<() => Promise<DesktopServerStatus>>(),
  install: vi.fn<() => Promise<void>>(),
  remote: vi.fn<(op?: RemoteOp) => Promise<RemoteAccessView>>(),
}));

vi.mock("@/platform", async (original) => {
  const actual = await original<typeof import("@/platform")>();
  return {
    ...actual,
    platform: new Proxy(actual.platform, {
      get: (target, key) => {
        const native = {
          kind: shell.kind,
          openUrl: shell.openUrl,
          server: shell.kind === "tauri" ? { status: shell.status, install: shell.install, remote: shell.remote } : null,
        } as Record<PropertyKey, unknown>;
        return shell.kind !== "web" && key in native ? native[key] : Reflect.get(target, key);
      },
    }),
  };
});

/** The English messages the form shows here, rendered without a language provider. */
const t = en.settings.serverAccess;

describe("RelayHostForm", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
    shell.kind = "web";
    shell.openUrl.mockReset();
    shell.status.mockReset();
    shell.install.mockReset();
    shell.remote.mockReset();
    openUrl.mockClear();
    vi.useRealTimers();
  });

  it("opens the toodo.dev account deletion page before any host is set", () => {
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Manage or delete your toodo.dev account" }));

    expect(openUrl).toHaveBeenCalledWith("https://toodo.dev/account/#delete");
  });

  it("turns the demo on and reloads into it", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Try the demo" }));

    expect(localStorage.getItem("toodo-demo")).not.toBeNull();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("offers the toodo.dev sign-in of the account's primary machine in the desktop shell, beside the relay link", async () => {
    shell.kind = "tauri";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: null, linger: null, error: null });
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledOnce();
    expect(shell.openUrl).toHaveBeenCalledWith("https://toodo.dev/api/v1/account/open?native=1");
    expect(screen.getByLabelText("Relay link or host ID")).toBeInTheDocument();
  });

  it("offers the toodo.dev sign-in through the system browser in the mobile shell too", async () => {
    shell.kind = "capacitor";
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledWith("https://toodo.dev/api/v1/account/open?native=1");
  });

  it("leads with the toodo.dev sign-in in the mobile shell, above the relay link as the other way in", () => {
    shell.kind = "capacitor";
    render(<RelayHostForm />);

    const signIn = screen.getByRole("button", { name: "Sign in with your toodo.dev account" });
    const or = screen.getByText(t.relayHostOr);
    const host = screen.getByLabelText("Relay link or host ID");
    expect(screen.getByText(t.accountHint)).toBeInTheDocument();
    expect(signIn.compareDocumentPosition(or)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(or.compareDocumentPosition(host)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole("button", { name: "Open" })).toHaveAttribute("data-variant", "secondary");
  });

  it("offers local linking as soon as the first-start server is running", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    const status = { installed: true, running: true, version: null, service: "task", linger: null, error: null } as const;
    shell.status.mockResolvedValueOnce({ ...status, installed: false, running: false }).mockResolvedValue(status);
    render(<RelayHostForm />);

    expect(screen.queryByRole("region", { name: "Use this computer" })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(screen.getByRole("button", { name: "Link this computer and sign in" })).toBeEnabled();
  });

  it("shows the failed server install and retries it", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    const status = { installed: true, running: false, version: null, service: "task", linger: null, error: null } as const;
    shell.status.mockResolvedValueOnce({ ...status, error: "toodo init failed: Access is denied." }).mockResolvedValue({ ...status, running: true });
    shell.install.mockResolvedValue();
    await act(async () => { render(<RelayHostForm />); });

    expect(screen.getByRole("alert")).toHaveTextContent(t.localServerInstallFailed("toodo init failed: Access is denied."));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.localServerRetry })); });

    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: t.localServerRetry })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("button", { name: "Link this computer and sign in" })).toBeEnabled();
  });

  it("shows why a retry of the server install failed", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    shell.status.mockResolvedValue({ installed: true, running: false, version: null, service: "task", linger: null, error: "first failure" });
    shell.install.mockRejectedValue(new Error("second failure"));
    await act(async () => { render(<RelayHostForm />); });

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.localServerRetry })); });

    expect(screen.getByRole("alert")).toHaveTextContent(t.localServerInstallFailed("second failure"));
    expect(screen.getByRole("button", { name: t.localServerRetry })).toBeEnabled();
  });

  it("shows the approval code, then signs in to the linked host instead of the primary machine", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    shell.status.mockResolvedValue({ installed: true, running: true, version: null, service: "task", linger: null, error: null });
    const service = "https://toodo.dev";
    const verificationUrl = `${service}/connect/?code=ABCD-EFGH`;
    const relayHost = "abcdefghijklmnopqrstuvwxya";
    shell.remote
      .mockResolvedValueOnce({ state: "connecting", service, userCode: "ABCD-EFGH", verificationUrl, expiresAt: 2_000_000_000 })
      .mockResolvedValueOnce({ state: "starting", service, handle: "alice" })
      .mockResolvedValue({ state: "online", service, handle: "alice", relayHost });
    await act(async () => { render(<RelayHostForm />); });

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Link this computer and sign in" })); });
    expect(screen.getByText(/ABCD-EFGH/)).toHaveAttribute("role", "status");
    expect(openUrl).toHaveBeenCalledWith(verificationUrl);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(shell.openUrl).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(2_000));

    expect(shell.remote.mock.calls).toEqual([["connect"], [], []]);
    expect(shell.openUrl).toHaveBeenCalledWith(`${service}/api/v1/account/open?host=${relayHost}&native=1`);
    expect(localStorage.getItem("toodo-relay-host")).toBe(relayHost);
  });

  it("asks only for the relay link on the web", () => {
    render(<RelayHostForm />);

    expect(screen.getByLabelText("Relay link or host ID")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in with your toodo.dev account" })).toBeNull();
    expect(screen.queryByText(t.accountHint)).toBeNull();
    expect(screen.queryByText(t.relayHostOr)).toBeNull();
    expect(screen.getByRole("button", { name: "Open" })).toHaveAttribute("data-variant", "primary");
  });
});
