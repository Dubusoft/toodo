import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerAccess } from "@/components/server-access";
import { overPlainHttp } from "@/components/server-access-shared";
import { en } from "@/locales/en";
import { reachability, retryNow } from "@/web/connection";
import { messagesFor } from "@/lib/i18n";
import { accountSignInUrl, guessDeviceLabel, localizeDeviceLabel } from "@/web/devices";
import { getToken } from "@/web/session";

/** The host the app reaches through the relay and the grant its page opened with, as `@/web/server` reads them. */
const relay = vi.hoisted(() => ({ host: null as string | null, grant: null as string | null }));

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/web/opener", () => ({ openUrl }));

vi.mock("@/web/server", async (original) => ({
  ...(await original<typeof import("@/web/server")>()),
  get relayHost() {
    return relay.host;
  },
  get accountGrant() {
    return relay.grant;
  },
}));

/** The runtime `@/platform` reports: the web, unless a test puts the app in a native shell, whose links open here. */
const shell = vi.hoisted(() => ({ kind: "web" as "web" | "tauri" | "capacitor", openUrl: vi.fn(async (_url: string) => {}) }));

vi.mock("@/platform", async (original) => {
  const actual = await original<typeof import("@/platform")>();
  return {
    ...actual,
    platform: new Proxy(actual.platform, {
      get: (target, key) => {
        const native = { kind: shell.kind, openUrl: shell.openUrl } as Record<PropertyKey, unknown>;
        return shell.kind !== "web" && key in native ? native[key] : Reflect.get(target, key);
      },
    }),
  };
});

const deviceToken = "d".repeat(64);

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function signIn(code: string) {
  return {
    request: `request-${code}`,
    code,
    expiresAt: 1_791_972_300,
    platform: "macos",
    commands: {
      linux: `linux approves ${code}`,
      macos: `macos approves ${code}`,
      windows: `windows approves ${code}`,
    },
  };
}

/** A server whose sign-ins answer `wait` in turn for every poll, the last one from then on. */
function fakeServer(...wait: Array<"waiting" | "approved" | "over">) {
  const codes = ["7K2M-9QXD-4TRB", "8M3N-0RYE-5VSC"];
  return vi.fn(async (path: string, init: RequestInit = {}) => {
    if (path === "/api/sign-in") return reply(201, signIn(codes.shift()!));
    if (path === "/api/sign-in/wait") {
      const state = wait.length > 1 ? wait.shift()! : wait[0];
      if (state === "waiting") return reply(202, { expiresAt: 1_791_972_300 });
      if (state === "over") return new Response("Toodo API: this sign-in expired or was already used", { status: 410 });
      const { request } = JSON.parse(String(init.body)) as { request: string };
      return reply(201, { device: { id: 3, label: request, createdAt: 3, lastSeenAt: 3, revokedAt: null, expiresAt: null, scope: "full", current: true }, token: deviceToken });
    }
    return reply(404, "not found");
  });
}

function renderAccess() {
  render(
    <ServerAccess>
      <p>App</p>
    </ServerAccess>,
  );
}

const started = (server: ReturnType<typeof fakeServer>) =>
  server.mock.calls.filter(([path]) => path === "/api/sign-in").map(([, init]) => JSON.parse(String(init?.body)));

describe("ServerAccess", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    relay.host = null;
    relay.grant = null;
    shell.kind = "web";
    shell.openUrl.mockReset();
  });

  it.each(["tauri", "capacitor"] as const)("opens the toodo.dev sign-in in the system browser in the %s shell, with no link that leaves the app", async (kind) => {
    shell.kind = kind;
    const host = "abcdefghijklmnopqrstuvwxya";
    relay.host = host;
    vi.stubGlobal("fetch", fakeServer("waiting"));
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByText(/Finish signing in to your toodo.dev account in your browser/)).toBeInTheDocument();
    expect(screen.getByText("Sign in with your toodo.dev account to open your tasks.")).toBeInTheDocument();
    expect(shell.openUrl).toHaveBeenCalledOnce();
    expect(shell.openUrl).toHaveBeenCalledWith(`https://toodo.dev/api/v1/account/open?host=${host}&native=1&prompt=select_account`);
    expect(screen.queryByRole("link", { name: "Sign in with your toodo.dev account" })).toBeNull();
  });

  it("says so when the desktop shell cannot open the browser", async () => {
    shell.kind = "tauri";
    shell.openUrl.mockRejectedValueOnce(new Error("no browser"));
    relay.host = "abcdefghijklmnopqrstuvwxya";
    vi.stubGlobal("fetch", fakeServer("waiting"));
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Sign in with your toodo.dev account" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Your browser could not be opened. Check your default browser, then try signing in again.");
    expect(screen.getByText("no browser")).toBeInTheDocument();
    expect(screen.queryByText(/Finish signing in/)).toBeNull();
  });

  it("offers only the toodo.dev sign-in on a server linked to an account, with no command", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    const server = fakeServer("waiting");
    vi.stubGlobal("fetch", server);
    renderAccess();

    const account = await screen.findByRole("link", { name: "Sign in with your toodo.dev account" });
    expect(account.getAttribute("href")).toContain("host=abcdefghijklmnopqrstuvwxya");
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show a new command" })).toBeNull();
    expect(started(server)).toEqual([]);
  });

  it("says it is connecting, and claims no linked account, until a relay host answers", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    let answer: (response: Response) => void = () => {};
    const server = fakeServer("waiting");
    vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) =>
      path === "/api/sign-in/account" ? new Promise<Response>((resolve) => { answer = resolve; }) : server(path, init)));
    renderAccess();

    expect(screen.getByText("Connecting to the server...")).toHaveAttribute("role", "status");
    expect(screen.queryByText("Sign in with your toodo.dev account to open your tasks.")).toBeNull();
    expect(screen.queryByRole("link", { name: "Sign in with your toodo.dev account" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Use a different server" })).toBeNull();

    await act(async () => answer(reply(404, "not found")));

    expect(await screen.findByRole("link", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.getByText("Sign in with your toodo.dev account to open your tasks.")).toBeInTheDocument();
    expect(screen.queryByText("Connecting to the server...")).toBeNull();
  });

  it("says a relay host did not answer, offers the account's current server instead, and asks it again once the server answers", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    const server = fakeServer("waiting");
    let reachable = false;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (!reachable) throw new TypeError("could not reach the host through the relay: no session within 15 s");
      return server(path, init);
    }));
    renderAccess();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This server did not answer. It may be offline.");
    expect(alert).not.toHaveTextContent("TypeError");
    const raw = screen.getByText("could not reach the host through the relay: no session within 15 s");
    expect(raw.closest("details")).not.toBeNull();
    expect(raw.closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("Error details").tagName).toBe("SUMMARY");
    expect(screen.queryByRole("button", { name: "Retry now" })).toBeNull();
    expect(screen.queryByText("Sign in with your toodo.dev account to open your tasks.")).toBeNull();

    expect(screen.queryByRole("button", { name: "Use a different server" })).toBeNull();
    // The sign-in names no host, so toodo.dev opens the account's current server in place of this one.
    expect(screen.getByText("To open the server your toodo.dev account has now, sign in with that account.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in with your toodo.dev account" }).getAttribute("href")).not.toContain("host=");

    // The failed question marked the server unreachable, so the offline banner's retry brings it back.
    await waitFor(() => expect(reachability()).toBe("unreachable"));
    reachable = true;
    act(() => retryNow());
    // The unreachable screen has the same sign-in link, so wait for the sign-in screen's own intro.
    expect(await screen.findByText("Sign in with your toodo.dev account to open your tasks.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(reachability()).toBe("reachable");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("falls back to the command when the toodo.dev sign-in fails", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    relay.grant = "a".repeat(64);
    const server = fakeServer("waiting");
    vi.stubGlobal("fetch", server);
    vi.resetModules();
    const { ServerAccess: FreshAccess } = await import("@/components/server-access");
    render(
      <FreshAccess>
        <p>App</p>
      </FreshAccess>,
    );

    expect(await screen.findByText(/Signing in with your toodo.dev account did not work/)).toBeInTheDocument();
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
  });

  it("shows a command per system with its code, the server's system first, and copies it", async () => {
    const server = fakeServer("waiting");
    vi.stubGlobal("fetch", server);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderAccess();

    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "macOS" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText(/approves the code 7K2M-9QXD-4TRB once/)).toBeInTheDocument();
    expect(screen.getByText(/Waiting for the command to run/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Access token")).toBeNull();
    expect(screen.queryByRole("button", { name: "Use a pairing code" })).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Windows" }));
    expect(screen.getByText("windows approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("windows approves 7K2M-9QXD-4TRB"));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(started(server)).toEqual([{ label: guessDeviceLabel(navigator.userAgent), scope: "full", expiresInDays: 90 }]);
  });

  it("signs in with a device token of its own once the command ran", async () => {
    const server = fakeServer("approved");
    vi.stubGlobal("fetch", server);
    renderAccess();

    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(getToken()).toBe(deviceToken);
    const waited = server.mock.calls.find(([path]) => path === "/api/sign-in/wait");
    expect(JSON.parse(String(waited?.[1]?.body))).toEqual({ request: "request-7K2M-9QXD-4TRB" });
  });

  /** A server with a password set: the command waits, and the password signs in when it is `right`. It says whether it
   * takes the password from this browser when `available` is given, as servers from before plain HTTP on a private
   * network could send it did not. */
  function passwordServer(right: string, available?: boolean) {
    const commandServer = fakeServer("waiting");
    return vi.fn(async (path: string, init: RequestInit = {}) => {
      if (path !== "/api/sign-in/password") return commandServer(path, init);
      if (init.method === undefined) return reply(200, available === undefined ? { enabled: true } : { enabled: true, available });
      const { password } = JSON.parse(String(init.body)) as { password: string };
      return password === right
        ? reply(201, { device: { id: 4, label: "Phone", createdAt: 4, lastSeenAt: 4, revokedAt: null, expiresAt: null, scope: "full", current: true }, token: deviceToken })
        : reply(403, { code: "rejected", kind: "rejected", message: "the password is wrong" });
    });
  }

  /** A server opened directly whose `GET /api/sign-in/account` names `host`, and that takes `right` as its password. */
  function linkedServer(host: string | null) {
    const server = passwordServer("correct horse battery staple");
    return vi.fn(async (path: string, init: RequestInit = {}) =>
      path === "/api/sign-in/account" && init.method === undefined ? reply(200, { host }) : server(path, init),
    );
  }

  it("offers only the toodo.dev sign-in on a linked server opened directly, with the password and the command folded away", async () => {
    vi.stubGlobal("isSecureContext", true);
    const host = "abcdefghijklmnopqrstuvwxya";
    const server = linkedServer(host);
    vi.stubGlobal("fetch", server);
    renderAccess();

    const account = await screen.findByRole("link", { name: "Sign in with your toodo.dev account" });
    expect(account.getAttribute("href")).toBe(accountSignInUrl(host));
    expect(account.getAttribute("href")).toBe(`https://toodo.dev/api/v1/account/open?host=${host}`);
    const summary = screen.getByText("Other ways to sign in (for server admins)");
    expect(screen.queryByLabelText("Server password")).toBeNull();
    expect(screen.queryByText("macos approves 7K2M-9QXD-4TRB")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show a new command" })).toBeNull();
    expect(server.mock.calls.some(([path, init]) => path === "/api/sign-in" && init?.method === "POST")).toBe(false);

    fireEvent.click(summary);
    expect(await screen.findByLabelText("Server password")).toBeInTheDocument();
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
    expect(account.compareDocumentPosition(screen.getByLabelText("Server password")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(server.mock.calls.filter(([path, init]) => path === "/api/sign-in" && init?.method === "POST")).toHaveLength(1);
  });

  it("offers no toodo.dev sign-in on a server opened directly that is not linked", async () => {
    vi.stubGlobal("isSecureContext", true);
    const server = linkedServer(null);
    vi.stubGlobal("fetch", server);
    renderAccess();

    expect(await screen.findByLabelText("Server password")).toBeInTheDocument();
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
    await waitFor(() => expect(server.mock.calls.some(([path]) => path === "/api/sign-in/account")).toBe(true));
    expect(screen.queryByRole("link", { name: "Sign in with your toodo.dev account" })).toBeNull();
  });

  it("signs in with the server password on a secure page, beside the command", async () => {
    vi.stubGlobal("isSecureContext", true);
    const server = passwordServer("correct horse battery staple");
    vi.stubGlobal("fetch", server);
    renderAccess();

    const field = await screen.findByLabelText("Server password");
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "not the password" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with password" }));
    expect(await screen.findByText("The password is wrong.")).toBeInTheDocument();
    expect(getToken()).toBeNull();

    fireEvent.change(field, { target: { value: "correct horse battery staple" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(getToken()).toBe(deviceToken);
    const posted = server.mock.calls.filter(([path, init]) => path === "/api/sign-in/password" && init?.method === "POST");
    expect(JSON.parse(String(posted.at(-1)?.[1]?.body))).toEqual({
      password: "correct horse battery staple",
      label: guessDeviceLabel(navigator.userAgent),
      scope: "full",
      expiresInDays: 90,
    });
    expect(started(server)).toHaveLength(1);
  });

  it("does not ask for the server password on a plain HTTP page the server does not take it from", async () => {
    vi.stubGlobal("isSecureContext", false);
    for (const available of [undefined, false]) {
      vi.stubGlobal("fetch", passwordServer("correct horse battery staple", available));
      renderAccess();

      expect(await screen.findByText(/does not take its password on this unencrypted page/)).toBeInTheDocument();
      expect(screen.queryByLabelText("Server password")).toBeNull();
      expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
      cleanup();
    }
  });

  it("asks for the server password on a plain HTTP page from a private network, warning that it is unencrypted", async () => {
    vi.stubGlobal("isSecureContext", false);
    vi.stubGlobal("fetch", passwordServer("correct horse battery staple", true));
    renderAccess();

    const field = await screen.findByLabelText("Server password");
    expect(screen.getByText(/the password crosses the network as plain text/)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "correct horse battery staple" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with password" }));
    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(getToken()).toBe(deviceToken);
  });

  it("warns that the sign-in is unencrypted on a page opened over plain HTTP, and still signs in", async () => {
    vi.stubGlobal("isSecureContext", false);
    vi.stubGlobal("fetch", fakeServer("approved"));
    renderAccess();

    expect(screen.getByRole("note")).toBeInTheDocument();
    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(getToken()).toBe(deviceToken);
  });

  it("says when the command expired and shows a new one", async () => {
    const server = fakeServer("over", "waiting");
    vi.stubGlobal("fetch", server);
    renderAccess();

    expect(await screen.findByRole("alert")).toHaveTextContent("expired or was already used");
    expect(getToken()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show a new command" }));

    expect(await screen.findByText("macos approves 8M3N-0RYE-5VSC")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(started(server)).toHaveLength(2);
  });

  it("asks for a read-only device whose token never expires when its settings say so", async () => {
    const server = fakeServer("waiting");
    vi.stubGlobal("fetch", server);
    renderAccess();
    await screen.findByText("macos approves 7K2M-9QXD-4TRB");

    fireEvent.click(screen.getByText("Device name and access"));
    fireEvent.change(screen.getByLabelText("Device name"), { target: { value: " Work laptop " } });
    fireEvent.click(screen.getByRole("combobox", { name: "Access" }));
    fireEvent.click(await screen.findByRole("option", { name: "Read-only" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Sign-in expires when unused for" }));
    fireEvent.click(await screen.findByRole("option", { name: "Never expires" }));
    fireEvent.click(screen.getByRole("button", { name: "Show a new command" }));

    expect(await screen.findByText("macos approves 8M3N-0RYE-5VSC")).toBeInTheDocument();
    expect(started(server)[1]).toEqual({ label: "Work laptop", scope: "read", expiresInDays: null });
  });
});

describe("ServerAccess opened from a toodo.dev sign-in", () => {
  const grant = "a".repeat(64);

  /** The sign-in screen's module as a page of the relay app opened with a grant loads it, after `before` ran. */
  async function openedWithGrant(before: () => void) {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    relay.grant = grant;
    vi.resetModules();
    before();
    const { ServerAccess: Access } = await import("@/components/server-access");
    const session = await import("@/web/session");
    render(
      <Access>
        <p>App</p>
      </Access>,
    );
    return session;
  }

  /** A server that answers a sign-in with the account's grant, and the sign-in by command. */
  function accountServer() {
    const commands = fakeServer("waiting");
    return vi.fn(async (path: string, init: RequestInit = {}) =>
      path === "/api/sign-in/account" ? reply(201, { token: deviceToken }) : commands(path, init));
  }
  const traded = (server: ReturnType<typeof accountServer>) =>
    server.mock.calls.filter(([path, init]) => path === "/api/sign-in/account" && init?.method === "POST");

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    relay.host = null;
    relay.grant = null;
  });

  it("signs a browser that was signed out in with the grant", async () => {
    const server = accountServer();
    vi.stubGlobal("fetch", server);
    const session = await openedWithGrant(() => {});

    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(session.getToken()).toBe(deviceToken);
    expect(JSON.parse(String(traded(server)[0]?.[1]?.body))).toMatchObject({ grant });
  });

  it("drops the grant of a page opened signed in, so logging out there stays signed out", async () => {
    const server = accountServer();
    vi.stubGlobal("fetch", server);
    const session = await openedWithGrant(() => localStorage.setItem("toodo-server-token", "s".repeat(64)));
    expect(screen.getByText("App")).toBeInTheDocument();

    act(() => session.forgetToken());

    expect(await screen.findByRole("link", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.queryByText("App")).toBeNull();
    expect(screen.queryByText(/Signing in with your toodo.dev account/)).toBeNull();
    expect(traded(server)).toEqual([]);
    expect(session.getToken()).toBeNull();
  });
});

describe("guessDeviceLabel", () => {
  it("names the browser and the system", () => {
    const android =
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36";
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";
    const edge =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36 Edg/129.0";
    expect(guessDeviceLabel(android)).toBe("Chrome on Android");
    expect(guessDeviceLabel(iphone)).toBe("Safari on iOS");
    expect(guessDeviceLabel(edge)).toBe("Edge on Windows");
    expect(guessDeviceLabel("curl/8.5")).toBe("Browser");
  });

  it("names the app, not a browser, inside the desktop and mobile shells", () => {
    const webview2 =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36 Edg/129.0";
    const wkwebview = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
    const androidWebview =
      "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0 Mobile Safari/537.36";
    expect(guessDeviceLabel(webview2, en, "tauri")).toBe("Toodo app on Windows");
    expect(guessDeviceLabel(wkwebview, en, "tauri")).toBe("Toodo app on macOS");
    expect(guessDeviceLabel(androidWebview, en, "capacitor")).toBe("Toodo app on Android");
    expect(guessDeviceLabel("unknown", en, "tauri")).toBe("Toodo app");
  });
});

describe("localizeDeviceLabel", () => {
  const ko = messagesFor("ko");

  it("writes a default label of either language in the language shown", () => {
    expect(localizeDeviceLabel("Windows\uC758 Chrome", en)).toBe("Chrome on Windows");
    expect(localizeDeviceLabel("Chrome on Windows", ko)).toBe("Windows\uC758 Chrome");
    expect(localizeDeviceLabel("macOS\uC758 Toodo \uC571", en)).toBe("Toodo app on macOS");
    expect(localizeDeviceLabel("Toodo app on iOS", ko)).toBe("iOS\uC758 Toodo \uC571");
    expect(localizeDeviceLabel("Toodo \uC571", en)).toBe("Toodo app");
    expect(localizeDeviceLabel("\uBE0C\uB77C\uC6B0\uC800", en)).toBe("Browser");
    expect(localizeDeviceLabel("Browser", ko)).toBe("\uBE0C\uB77C\uC6B0\uC800");
    expect(localizeDeviceLabel("Linux\uC758 \uBE0C\uB77C\uC6B0\uC800", en)).toBe("Browser on Linux");
  });

  it("leaves a name the person typed, and a bare browser name, as it is", () => {
    expect(localizeDeviceLabel("My laptop", ko)).toBe("My laptop");
    expect(localizeDeviceLabel("Chrome on Windows 11", ko)).toBe("Chrome on Windows 11");
    expect(localizeDeviceLabel("Chrome", ko)).toBe("Chrome");
  });
});

describe("overPlainHttp", () => {
  it("is true only on a page that is not a secure context", () => {
    expect(overPlainHttp({ isSecureContext: false })).toBe(true);
    expect(overPlainHttp({ isSecureContext: true })).toBe(false);
  });
});
