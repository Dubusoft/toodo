import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installCommands, RelayHostForm } from "@/components/relay-host-form";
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

/** The label of the field for a server link, and a host id it accepts. */
const LINK = en.settings.serverAccess.relayHost;
const HOST_ID = "abcdefghijklmnopqrstuvwxya";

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

    fireEvent.click(screen.getByRole("button", { name: "Try the demo" }));

    expect(localStorage.getItem("toodo-demo")).not.toBeNull();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("offers the toodo.dev sign-in of the account's primary machine in the desktop shell, beside the relay link", async () => {
    shell.kind = "tauri";
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledOnce();
    expect(shell.openUrl).toHaveBeenCalledWith("https://toodo.dev/api/v1/account/open?native=1");
    expect(screen.getByRole("button", { name: t.relayHostToggle })).toBeInTheDocument();
  });

  it("offers the toodo.dev sign-in through the system browser in the mobile shell too", async () => {
    shell.kind = "capacitor";
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledWith("https://toodo.dev/api/v1/account/open?native=1");
  });

  it("leads with the toodo.dev sign-in in the mobile shell, above the folded server link as the other way in", () => {
    shell.kind = "capacitor";
    render(<RelayHostForm />);

    const signIn = screen.getByRole("button", { name: "Sign in with your toodo.dev account" });
    const toggle = screen.getByRole("button", { name: t.relayHostToggle });
    expect(screen.getByText(whole(t.accountHint))).toBeInTheDocument();
    expect(signIn.compareDocumentPosition(toggle)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText(LINK)).toBeNull();
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle.compareDocumentPosition(screen.getByLabelText(LINK))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByText(t.relayHostLinked)).toBeInTheDocument();
    expect(screen.getByText(t.relayHostWhere(en.settings.sections.devices, en.settings.remoteAccess.title))).toBeInTheDocument();
    expect(screen.getByLabelText(LINK)).toHaveAttribute("placeholder", t.relayHostPlaceholder);
    expect(screen.getByRole("button", { name: "Open" })).toHaveAttribute("data-variant", "secondary");
  });

  it.each(["tauri", "capacitor"] as const)("opens the relay host from a pasted server link in the %s shell once the link field is opened", (kind) => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    shell.kind = kind;
    render(<RelayHostForm />);

    fireEvent.click(screen.getByRole("button", { name: t.relayHostToggle }));
    fireEvent.change(screen.getByLabelText(LINK), { target: { value: `https://app.toodo.dev/#host=${HOST_ID}` } });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(localStorage.getItem("toodo-relay-host")).toBe(HOST_ID);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("offers local linking as soon as the first-start server is running", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    const status = { installed: true, running: true, version: null, service: "task", linger: null, error: null } as const;
    shell.status.mockResolvedValueOnce({ ...status, installed: false, running: false }).mockResolvedValue(status);
    shell.install.mockResolvedValue();
    render(<RelayHostForm />);
    choose(t.startInstall, t.installHere);

    expect(screen.getByRole("region", { name: "Use this computer" })).toHaveTextContent(t.localServerInstalling);
    expect(screen.getByText(t.localServerInstalling)).toHaveAttribute("role", "status");
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(screen.queryByText(t.localServerInstalling)).toBeNull();

    expect(screen.getByRole("button", { name: "Link this computer and sign in" })).toBeEnabled();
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
    render(<RelayHostForm />);
    choose(t.startInstall, t.installHere);
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.getByText(t.localServerInstalling)).toHaveAttribute("role", "status");
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.getByText(t.localServerInstalling)).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Link this computer and sign in" })).toBeEnabled();
  });

  it("shows why installing the local server failed, without installing again while polling", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: "task", linger: null, error: null });
    shell.install.mockRejectedValue(new Error("disk full"));
    render(<RelayHostForm />);
    choose(t.startInstall, t.installHere);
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
    choose(t.startInstall, t.installHere);
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(screen.getByText(t.localServerInstalling)).toBeInTheDocument();
    expect(shell.install).not.toHaveBeenCalled();
  });

  it("never installs the local server on the connect path or the install-elsewhere path", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: "task", linger: null, error: null });
    render(<RelayHostForm />);
    choose(t.startInstall, t.installElsewhere);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    choose(t.installElsewhereNext);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    cleanup();
    render(<RelayHostForm />);
    choose(t.startConnect);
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
    render(<RelayHostForm />);
    choose(t.startInstall, t.installHere);
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(screen.getByRole("alert")).toHaveTextContent(t.localServerInstallFailed);
    expect(screen.getByText("toodo init failed: Access is denied.")).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.localServerRetry })); });

    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: t.localServerRetry })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("button", { name: "Link this computer and sign in" })).toBeEnabled();
  });

  it("shows why a retry of the server install failed", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: true, running: false, version: null, service: "task", linger: null, error: "first failure" });
    shell.install.mockRejectedValue(new Error("second failure"));
    render(<RelayHostForm />);
    choose(t.startInstall, t.installHere);
    await act(() => vi.advanceTimersByTimeAsync(0));

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t.localServerRetry })); });

    expect(screen.getByRole("alert")).toHaveTextContent(t.localServerInstallFailed);
    expect(screen.getByText("second failure")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.localServerRetry })).toBeEnabled();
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
    choose(t.startInstall, t.installHere);
    await act(() => vi.advanceTimersByTimeAsync(0));

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Link this computer and sign in" })); });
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
    expect(screen.getByRole("button", { name: t.relayHostToggle })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText(LINK)).toBeNull();
    expect(screen.queryByRole("button", { name: t.startInstall })).toBeNull();
    expect(screen.queryByRole("button", { name: t.startConnect })).toBeNull();
    expect(screen.queryByText(t.accountNoMachineHere)).toBeNull();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.getByRole("button", { name: "Try the demo" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: shown(t.manageAccount) })).toBeInTheDocument();
  });

  it("orders the install-or-connect choice install first, with a hint under each", () => {
    shell.kind = "tauri";
    signIn.error = "machine";
    render(<RelayHostForm />);

    const install = screen.getByRole("button", { name: t.startInstall });
    const connect = screen.getByRole("button", { name: t.startConnect });
    expect(install.compareDocumentPosition(connect)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByText(t.startInstallHint)).toBeInTheDocument();
    expect(screen.getByText(whole(t.startConnectHint))).toBeInTheDocument();
    expect(screen.queryByLabelText(LINK)).toBeNull();

    choose("Back");
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.startInstall })).toBeNull();
  });

  it("offers installing on this computer or on another server, and goes back from each", () => {
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockReturnValue(new Promise(() => {}));
    render(<RelayHostForm />);

    choose(t.startInstall);
    const here = screen.getByRole("button", { name: t.installHere });
    expect(here.compareDocumentPosition(screen.getByRole("button", { name: t.installElsewhere }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByText(t.installHereHint)).toBeInTheDocument();
    expect(screen.getByText(t.installElsewhereHint)).toBeInTheDocument();

    choose(t.installHere);
    expect(screen.getByText(t.localServerInstalling)).toHaveAttribute("role", "status");
    choose("Back");
    choose(t.installElsewhere);
    expect(screen.getByRole("region", { name: t.installElsewhere })).toBeInTheDocument();
    choose("Back");
    expect(screen.getByRole("button", { name: t.installHere })).toBeInTheDocument();
    choose("Back");
    expect(screen.getByRole("button", { name: t.startInstall })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try the demo" })).toBeInTheDocument();
    choose("Back");
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
  });

  it("shows the one-line install commands for another server, then connects to it", async () => {
    shell.kind = "tauri";
    signIn.error = "machine";
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<RelayHostForm />);
    choose(t.startInstall, t.installElsewhere);

    const commands = installCommands(__TOODO_VERSION__);
    expect(screen.getByLabelText(t.installCommandPosix)).toHaveTextContent(commands.posix);
    const windows = commands.windows;
    expect(screen.getByLabelText(t.platforms.windows)).toHaveTextContent(windows);
    await act(async () => { fireEvent.click(screen.getAllByRole("button", { name: t.copy })[1]!); });
    expect(writeText).toHaveBeenCalledWith(windows);
    expect(screen.getByRole("button", { name: t.copied })).toBeInTheDocument();

    choose(t.installElsewhereNext);
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.relayHostToggle })).toBeInTheDocument();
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
    choose(t.startInstall, t.installElsewhere);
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
    expect(status.compareDocumentPosition(screen.getByRole("button", { name: t.startInstall }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole("button", { name: t.startConnect })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText(LINK)).toBeNull();

    choose("Back");
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.relayHostToggle })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("installs the server on this computer once when the account has no server and that is chosen", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: "task", linger: null, error: null });
    shell.install.mockReturnValue(new Promise(() => {}));
    render(<RelayHostForm />);
    choose(t.startInstall, t.installHere);
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(shell.install).toHaveBeenCalledOnce();
    expect(screen.getByText(t.localServerInstalling)).toHaveAttribute("role", "status");
  });

  it("reaches the sign-in without installing when the account has no server and another server or connecting is chosen", async () => {
    vi.useFakeTimers();
    shell.kind = "tauri";
    signIn.error = "machine";
    shell.status.mockResolvedValue({ installed: false, running: false, version: null, service: "task", linger: null, error: null });
    render(<RelayHostForm />);

    choose(t.startInstall, t.installElsewhere, t.installElsewhereNext);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();

    cleanup();
    render(<RelayHostForm />);
    choose(t.startConnect);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("button", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.relayHostToggle })).toBeInTheDocument();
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
    expect(screen.queryByRole("button", { name: t.startInstall })).toBeNull();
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
    expect(screen.queryByRole("button", { name: t.startInstall })).toBeNull();
  });

  it("asks only for the server link on the web, with where to find it and no fold", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    render(<RelayHostForm />);

    expect(screen.getByLabelText(LINK)).toHaveAttribute("placeholder", t.relayHostPlaceholder);
    expect(screen.getByText(t.relayHostIntro)).toBeInTheDocument();
    expect(screen.getByText(t.relayHostWhere(en.settings.sections.devices, en.settings.remoteAccess.title))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.relayHostToggle })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in with your toodo.dev account" })).toBeNull();
    expect(screen.queryByText(whole(t.accountHint))).toBeNull();
    expect(screen.getByRole("button", { name: "Open" })).toHaveAttribute("data-variant", "primary");

    fireEvent.change(screen.getByLabelText(LINK), { target: { value: HOST_ID } });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(localStorage.getItem("toodo-relay-host")).toBe(HOST_ID);
    expect(reload).toHaveBeenCalledOnce();
  });
});
