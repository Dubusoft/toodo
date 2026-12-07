import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installCommands, RelayHostForm } from "@/components/relay-host-form";
import type { RemoteAccessView, RemoteOp } from "@/lib/remote-access";
import { en } from "@/locales/en";
import type { DesktopServerStatus } from "@/platform";
import { accountSignInUrl } from "@/web/devices";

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

/** The error of a toodo.dev sign-in the page opened with, which `@/web/server` reads from the launch link. */
const signIn = vi.hoisted(() => ({ error: null as "machine" | "serverOffline" | null, leftServer: false }));
vi.mock("@/web/server", async (original) => {
  const actual = await original<typeof import("@/web/server")>();
  return {
    ...actual,
    get accountSignInError() {
      return signIn.error;
    },
    get leftServer() {
      return signIn.leftServer;
    },
  };
});

/** The English messages the form shows here, rendered without a language provider. */
const t = en.settings.serverAccess;

/** The text a catalog string naming the domain shows. */
const shown = (text: string) => text.replace("{domain}", "toodo.dev");

/** Matches the element whose whole text is `text`, which the domain's own element splits up. */
const whole = (text: string) => (_: string, element: Element | null) => element?.textContent === shown(text);

/** Clicks the desktop first screen's choices named `labels`, in order. */
function choose(...labels: string[]) {
  for (const name of labels) fireEvent.click(screen.getByRole("button", { name }));
}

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
    signIn.error = null;
    signIn.leftServer = false;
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

    fireEvent.click(screen.getByRole("button", { name: "Look around first" }));

    expect(localStorage.getItem("toodo-demo")).not.toBeNull();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("offers the toodo.dev sign-in of the account's primary machine in the desktop shell", async () => {
    shell.kind = "tauri";
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledOnce();
    expect(shell.openUrl).toHaveBeenCalledWith("https://toodo.dev/api/v1/account/open?native=1");
  });

  it("offers the toodo.dev sign-in through the system browser in the mobile shell too", async () => {
    shell.kind = "capacitor";
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledWith("https://toodo.dev/api/v1/account/open?native=1");
  });

  it.each(["tauri", "capacitor"] as const)("shows only the toodo.dev account sign-in button, never a server link field, in the %s shell", (kind) => {
    shell.kind = kind;
    render(<RelayHostForm />);

    expect(screen.getByText(whole(t.accountHint))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("link", { name: t.account })).toBeNull();
  });

  it("starts linking this computer by itself as soon as the first-start server is running", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    const status = { installed: true, running: true, version: null, service: "task", linger: null, error: null } as const;
    shell.status.mockResolvedValueOnce({ ...status, installed: false, running: false }).mockResolvedValue(status);
    shell.install.mockResolvedValue();
    shell.remote.mockReturnValue(new Promise(() => {}));
    render(<RelayHostForm />);
    choose(t.startHere);

    expect(screen.getByRole("region", { name: "Use this computer" })).toHaveTextContent(t.localServerPreparing);
    expect(screen.getByText(t.localServerPreparing)).toHaveAttribute("role", "status");
    expect(screen.queryByRole("button", { name: t.localServerRetry })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(shell.remote.mock.calls).toEqual([["connect"]]);
    expect(screen.getByText(t.localServerPreparing)).toHaveAttribute("role", "status");
    expect(screen.queryByRole("button", { name: t.localServerRetry })).toBeNull();
  });

  it("installs the local server once when this computer has none, and keeps polling until it runs", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    const status = { installed: false, running: false, version: null, service: "task", linger: null, error: null } as const;
    shell.status
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce(status)
      .mockResolvedValue({ ...status, installed: true, running: true });
    shell.install.mockResolvedValue();
    shell.remote.mockReturnValue(new Promise(() => {}));
    render(<RelayHostForm />);
    choose(t.startHere);
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.getByText(t.localServerPreparing)).toHaveAttribute("role", "status");
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.getByText(t.localServerPreparing)).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(shell.install).toHaveBeenCalledOnce();
    expect(shell.remote.mock.calls).toEqual([["connect"]]);
    expect(screen.queryByRole("button", { name: t.localServerRetry })).toBeNull();
  });

  it("shows why installing the local server failed, without installing again while polling", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: "task", linger: null, error: null });
    shell.install.mockRejectedValue(new Error("disk full"));
    render(<RelayHostForm />);
    choose(t.startHere);
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(screen.getByRole("alert")).toHaveTextContent(t.localServerInstallFailed);
    expect(screen.getByText("disk full")).toBeInTheDocument();
    expect(shell.install).toHaveBeenCalledOnce();
  });

  it("does not install when the local server is installed but not running", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: true, running: false, version: null, service: "task", linger: null, error: null });
    render(<RelayHostForm />);
    choose(t.startHere);
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(screen.getByText(t.localServerPreparing)).toBeInTheDocument();
    expect(shell.install).not.toHaveBeenCalled();
  });

  it("never installs the local server on the connect path or the install-elsewhere path", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: "task", linger: null, error: null });
    render(<RelayHostForm />);
    choose(t.installElsewhere);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    choose(t.installElsewhereNext);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    cleanup();
    render(<RelayHostForm />);
    choose("Back");
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(shell.install).not.toHaveBeenCalled();
  });

  it("shows the failed server install and retries it", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    const status = { installed: true, running: false, version: null, service: "task", linger: null, error: null } as const;
    shell.status.mockResolvedValueOnce({ ...status, error: "toodo init failed: Access is denied." }).mockResolvedValue({ ...status, running: true });
    shell.install.mockResolvedValue();
    shell.remote.mockReturnValue(new Promise(() => {}));
    render(<RelayHostForm />);
    choose(t.startHere);
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(screen.getByRole("alert")).toHaveTextContent(t.localServerInstallFailed);
    expect(screen.getByText("toodo init failed: Access is denied.")).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.localServerRetry })); });

    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: t.localServerRetry })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(shell.remote.mock.calls).toEqual([["connect"]]);
    expect(screen.queryByRole("button", { name: t.localServerRetry })).toBeNull();
  });

  it("shows why a retry of the server install failed", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: true, running: false, version: null, service: "task", linger: null, error: "first failure" });
    shell.install.mockRejectedValue(new Error("second failure"));
    render(<RelayHostForm />);
    choose(t.startHere);
    await act(() => vi.advanceTimersByTimeAsync(0));

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.localServerRetry })); });

    expect(screen.getByRole("alert")).toHaveTextContent(t.localServerInstallFailed);
    expect(screen.getByText("second failure")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.localServerRetry })).toBeEnabled();
  });

  it("shows a Try again button only after linking failed, and links again with it", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: true, running: true, version: null, service: "task", linger: null, error: null });
    const service = "https://toodo.dev";
    shell.remote
      .mockResolvedValueOnce({ state: "failed", service, handle: null, error: "denied" })
      .mockReturnValue(new Promise(() => {}));
    render(<RelayHostForm />);
    choose(t.startHere);
    expect(screen.queryByRole("button", { name: t.localServerRetry })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(screen.getByRole("alert")).toHaveTextContent(t.localServerFailed("denied"));
    expect(shell.remote.mock.calls).toEqual([["connect"]]);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.localServerRetry })); });

    expect(shell.remote.mock.calls).toEqual([["connect"], ["connect"]]);
    expect(screen.queryByRole("button", { name: t.localServerRetry })).toBeNull();
    expect(screen.getByText(t.localServerPreparing)).toHaveAttribute("role", "status");
  });

  it("shows the approval code, then signs in to the linked host instead of the primary machine", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: true, running: true, version: null, service: "task", linger: null, error: null });
    const service = "https://toodo.dev";
    const verificationUrl = `${service}/connect/?code=ABCD-EFGH`;
    const relayHost = "abcdefghijklmnopqrstuvwxya";
    shell.remote
      .mockResolvedValueOnce({ state: "connecting", service, userCode: "ABCD-EFGH", verificationUrl, expiresAt: 2_000_000_000 })
      .mockResolvedValueOnce({ state: "starting", service, handle: "alice" })
      .mockResolvedValue({ state: "online", service, handle: "alice", relayHost });
    render(<RelayHostForm />);
    choose(t.startHere);
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(screen.getByText("ABCD-EFGH").closest("p")).toHaveAttribute("role", "status");
    expect(openUrl).toHaveBeenCalledWith(verificationUrl);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(shell.openUrl).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(2_000));

    expect(shell.remote.mock.calls).toEqual([["connect"], [], []]);
    expect(shell.openUrl).toHaveBeenCalledWith(`${service}/api/v1/account/open?host=${relayHost}&native=1`);
    expect(localStorage.getItem("toodo-relay-host")).toBe(relayHost);
  });

  it("opens the desktop shell on the toodo.dev sign-in, without the install-or-connect choice", () => {
    shell.kind = "tauri";
    render(<RelayHostForm />);

    expect(screen.getByText(whole(t.accountHint)).querySelector(".whitespace-nowrap")).toHaveTextContent(/^toodo\.dev$/);
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: t.startHere })).toBeNull();
    expect(screen.queryByRole("button", { name: t.installElsewhere })).toBeNull();
    expect(screen.queryByText(t.accountNoMachineHere)).toBeNull();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.getByRole("button", { name: "Look around first" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: shown(t.manageAccount) })).toBeInTheDocument();
  });

  it("shows one start button with its hint and a docs link to another computer, and no connect-to-a-server option", () => {
    shell.kind = "tauri";
    signIn.error = "machine";
    render(<RelayHostForm />);

    const start = screen.getByRole("button", { name: t.startHere });
    const docs = screen.getByRole("button", { name: t.installElsewhereDocs });
    expect(start.compareDocumentPosition(docs)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    choose(t.installElsewhereDocs);
    expect(openUrl).toHaveBeenCalledWith("https://github.com/Dubusoft/toodo/blob/main/docs/server.md#install-and-update");
    const details = screen.getByRole("button", { name: t.installElsewhere }).closest("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    expect(screen.getByText(t.startHereHint)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect to a server" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();

    choose("Back");
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.startHere })).toBeNull();
  });

  it("leads from the start button to the local install view, and goes back from each view", () => {
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockReturnValue(new Promise(() => {}));
    render(<RelayHostForm />);

    choose(t.startHere);
    expect(screen.getByText(t.localServerPreparing)).toHaveAttribute("role", "status");
    choose("Back");
    choose(t.installElsewhere);
    expect(screen.getByRole("region", { name: t.installElsewhere })).toBeInTheDocument();
    choose("Back");
    expect(screen.getByRole("button", { name: t.startHere })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Look around first" })).toBeInTheDocument();
    choose("Back");
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
  });

  it("shows the one-line install commands for another server, then connects to it", async () => {
    shell.kind = "tauri";
    signIn.error = "machine";
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<RelayHostForm />);
    choose(t.installElsewhere);

    const commands = installCommands(__TOODO_VERSION__);
    expect(screen.getByLabelText(t.installCommandPosix)).toHaveTextContent(commands.posix);
    const windows = commands.windows;
    expect(screen.getByLabelText(t.platforms.windows)).toHaveTextContent(windows);
    await act(async () => { fireEvent.click(screen.getAllByRole("button", { name: t.copy })[1]!); });
    expect(writeText).toHaveBeenCalledWith(windows);
    expect(screen.getByRole("button", { name: t.copied })).toBeInTheDocument();

    choose(t.installElsewhereNext);
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
  });

  it("points the install commands at the toodo.dev scripts on the dev channel and at the release's own on stable", () => {
    expect(installCommands("2.0.1-dev.470")).toEqual({
      posix: "curl -fsSL https://toodo.dev/install.sh | bash",
      windows: "irm https://toodo.dev/install.ps1 | iex",
    });
    expect(installCommands("2.1.0")).toEqual({
      posix:
        "curl -fsSL https://github.com/Dubusoft/toodo/releases/download/v2.1.0/install.sh | bash -s -- --version v2.1.0",
      windows:
        "& ([scriptblock]::Create((irm https://github.com/Dubusoft/toodo/releases/download/v2.1.0/install.ps1))) -Version v2.1.0",
    });
  });

  it("offers to copy an install command again two seconds after copying it", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<RelayHostForm />);
    choose(t.installElsewhere);
    const posix = installCommands(__TOODO_VERSION__).posix;
    expect(screen.getByLabelText(t.installCommandPosix).querySelectorAll("wbr")).toHaveLength(posix.split("/").length - 1);

    await act(async () => { fireEvent.click(screen.getAllByRole("button", { name: t.copy })[0]!); });
    expect(writeText).toHaveBeenCalledWith(posix);
    expect(screen.getByRole("button", { name: t.copied })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1_999));
    expect(screen.getByRole("button", { name: t.copied })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1));

    expect(screen.queryByRole("button", { name: t.copied })).toBeNull();
    expect(screen.getAllByRole("button", { name: t.copy })).toHaveLength(2);
  });

  it("opens the desktop shell on the install-or-connect choice when the account has no server, and goes back to the sign-in", () => {
    shell.kind = "tauri";
    signIn.error = "machine";
    render(<RelayHostForm />);

    const status = screen.getByText(t.accountNoMachineHere);
    expect(status).toHaveAttribute("role", "status");
    expect(status.compareDocumentPosition(screen.getByRole("button", { name: t.startHere }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole("button", { name: t.installElsewhere })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();

    choose("Back");
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("installs the server on this computer once when the account has no server and that is chosen", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: "task", linger: null, error: null });
    shell.install.mockReturnValue(new Promise(() => {}));
    render(<RelayHostForm />);
    choose(t.startHere);
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.getByText(t.localServerPreparing)).toHaveAttribute("role", "status");
  });

  it("reaches the sign-in without installing when the account has no server and another server or connecting is chosen", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: "task", linger: null, error: null });
    render(<RelayHostForm />);

    choose(t.installElsewhere, t.installElsewhereNext);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();

    cleanup();
    render(<RelayHostForm />);
    choose("Back");
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(shell.install).not.toHaveBeenCalled();
    expect(shell.status).not.toHaveBeenCalled();
  });

  it("keeps an account whose server is offline on the sign-in, without offering to install another", () => {
    shell.kind = "tauri";
    signIn.error = "serverOffline";
    render(<RelayHostForm />);

    const status = screen.getByText(t.accountServerOffline);
    expect(status).toHaveAttribute("role", "status");
    expect(status.compareDocumentPosition(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByRole("button", { name: t.startHere })).toBeNull();
    expect(screen.queryByText(t.accountNoMachineHere)).toBeNull();
  });

  it("shows the toodo.dev sign-in's offline server as an alert in the mobile shell", () => {
    shell.kind = "capacitor";
    signIn.error = "serverOffline";
    render(<RelayHostForm />);

    expect(screen.getByRole("alert")).toHaveTextContent(t.accountServerOffline);
  });

  it("says how to connect the next server right after the server was disconnected from Settings", () => {
    shell.kind = "tauri";
    signIn.leftServer = true;
    render(<RelayHostForm />);

    expect(screen.getByText(t.serverLeft)).toHaveAttribute("role", "status");
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
  });

  it("shows the toodo.dev sign-in's missing machine as an alert in the mobile shell", () => {
    shell.kind = "capacitor";
    signIn.error = "machine";
    render(<RelayHostForm />);

    expect(screen.getByRole("alert")).toHaveTextContent(t.accountNoMachine);
    expect(screen.queryByRole("button", { name: t.startHere })).toBeNull();
  });

  it("links to the toodo.dev account sign-in on the web, with no server link field", () => {
    render(<RelayHostForm />);

    expect(screen.getByText(whole(t.accountHint))).toBeInTheDocument();
    expect(screen.getByRole("link", { name: t.account })).toHaveAttribute("href", accountSignInUrl(null));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in with your toodo.dev account" })).toBeNull();
  });
});
