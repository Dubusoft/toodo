import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerAccess } from "@/components/server-access";
// Loaded up front: ServerAccess loads the wizard lazily, and these tests wait for the screen, not for a module transform.
import "@/components/setup-wizard";
import { guessDeviceLabel } from "@/web/devices";
import { getToken } from "@/web/session";

/** The host the app reaches through the relay, as `@/web/server` reads it. */
const relay = vi.hoisted(() => ({ host: null as string | null }));

const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/web/opener", () => ({ openUrl }));

vi.mock("@/web/server", async (original) => ({
  ...(await original<typeof import("@/web/server")>()),
  get relayHost() {
    return relay.host;
  },
}));

const deviceToken = "d".repeat(64);
const fresh = { needed: true, password: true, link: true };
const signInUrl = "https://toodo.dev/account/?mode=signin&code=WDJB-MJHT";
const accountSignIn = "https://toodo.dev/account/?mode=signin";

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A fresh server that takes either setup, unless `answers` (by path) say otherwise, and whose sign-in command waits. */
function fakeServer(answers: Record<string, () => Response> = {}) {
  return vi.fn(async (path: string, _init: RequestInit = {}) => {
    const answer = answers[path];
    if (answer) return answer();
    switch (path) {
      case "/api/setup":
        return reply(200, fresh);
      case "/api/setup/password":
        return reply(201, { device: { id: 1, label: "Browser", createdAt: 1, lastSeenAt: 1, revokedAt: null, expiresAt: null, scope: "full", current: true }, token: deviceToken });
      case "/api/setup/link":
        return reply(200, { signInUrl });
      case "/api/sign-in":
        return reply(201, {
          request: "request-7K2M-9QXD-4TRB",
          code: "7K2M-9QXD-4TRB",
          expiresAt: 1_791_972_300,
          platform: "macos",
          commands: { linux: "linux approves 7K2M-9QXD-4TRB", macos: "macos approves 7K2M-9QXD-4TRB", windows: "windows approves 7K2M-9QXD-4TRB" },
        });
      case "/api/sign-in/wait":
        return reply(202, { expiresAt: 1_791_972_300 });
      default:
        return reply(404, "not found");
    }
  });
}

const requests = (server: ReturnType<typeof fakeServer>, path: string) =>
  server.mock.calls.filter(([called]) => called === path).map(([, init]) => init);

function renderAccess() {
  render(
    <ServerAccess>
      <p>App</p>
    </ServerAccess>,
  );
}

async function openOtherWays() {
  fireEvent.click(await screen.findByText("Other ways"));
}

async function enterPassword(password: string, confirm: string) {
  await openOtherWays();
  fireEvent.click(await screen.findByRole("button", { name: "Use a server password instead" }));
  fireEvent.change(screen.getByLabelText("Server password"), { target: { value: password } });
  fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: confirm } });
  fireEvent.click(screen.getByRole("button", { name: "Set password and sign in" }));
}

describe("SetupWizard", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("isSecureContext", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    relay.host = null;
  });

  it("offers to link a fresh server opened directly to a toodo.dev account, before any sign-in starts", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server);
    renderAccess();

    expect(await screen.findByRole("heading", { name: "Set up this Toodo server" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText(/self.?hosted|\bhosted\b/i)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Link to your toodo.dev account" })).toHaveLength(1);
    expect(screen.getByText("Other ways").closest("details")).not.toHaveAttribute("open");
    expect(requests(server, "/api/sign-in")).toEqual([]);

    await openOtherWays();
    expect(screen.getByRole("button", { name: "Use a server password instead" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sign in another way" }));
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
  });

  it("sets the server password on the password fallback and signs this browser in with it", async () => {
    vi.stubGlobal("isSecureContext", false);
    const server = fakeServer();
    vi.stubGlobal("fetch", server);
    renderAccess();

    await openOtherWays();
    fireEvent.click(await screen.findByRole("button", { name: "Use a server password instead" }));
    expect(screen.getByText(/the password crosses the network as plain text/)).toBeInTheDocument();
    expect(screen.getByText("toodo password")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Server password"), { target: { value: "correct horse battery" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Set password and sign in" }));

    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(getToken()).toBe(deviceToken);
    expect(requests(server, "/api/setup/password").map((init) => JSON.parse(String(init?.body)))).toEqual([
      { password: "correct horse battery", label: guessDeviceLabel(navigator.userAgent), scope: "full", expiresInDays: 90 },
    ]);
    expect(requests(server, "/api/sign-in")).toEqual([]);
  });

  it("opens the account link in the platform browser on a native shell", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    openUrl.mockClear();
    vi.stubGlobal("fetch", fakeServer());
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Link to your toodo.dev account" }));

    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(signInUrl));
    expect(assign).not.toHaveBeenCalled();
  });

  it("asks a browser on another device for the setup code and sends it with either way", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const remote = { "/api/setup": () => reply(200, { ...fresh, code: true }) };
    const linkServer = fakeServer(remote);
    vi.stubGlobal("fetch", linkServer);
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Link to your toodo.dev account" }));
    expect(requests(linkServer, "/api/setup/link")).toEqual([]);
    fireEvent.change(screen.getByLabelText("Setup code"), { target: { value: " 7k2m-9qxd-4trb " } });
    fireEvent.click(screen.getByRole("button", { name: "Link to your toodo.dev account" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(signInUrl));
    expect(requests(linkServer, "/api/setup/link").map((init) => JSON.parse(String(init?.body)))).toEqual([{ setupCode: "7k2m-9qxd-4trb" }]);
    cleanup();

    const passwordServer = fakeServer(remote);
    vi.stubGlobal("fetch", passwordServer);
    renderAccess();
    fireEvent.change(await screen.findByLabelText("Setup code"), { target: { value: "7K2M-9QXD-4TRB" } });
    await enterPassword("correct horse battery", "correct horse battery");
    expect(await screen.findByText("App")).toBeInTheDocument();
    expect(requests(passwordServer, "/api/setup/password").map((init) => JSON.parse(String(init?.body)).setupCode)).toEqual(["7K2M-9QXD-4TRB"]);
  });

  it("refuses a password that is too short or not confirmed, without sending it", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server);
    renderAccess();

    await enterPassword("a".repeat(11), "a".repeat(11));
    expect(await screen.findByRole("alert")).toHaveTextContent("The password needs at least 12 characters.");

    fireEvent.change(screen.getByLabelText("Server password"), { target: { value: "correct horse battery" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "correct horse batter" } });
    fireEvent.click(screen.getByRole("button", { name: "Set password and sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The two passwords do not match.");
    expect(requests(server, "/api/setup/password")).toEqual([]);
    expect(getToken()).toBeNull();
  });

  it("shows the sign-in screen when another browser set the server up first", async () => {
    const taken = { code: "rejected", kind: "rejected", message: "this server is already set up; sign in instead" };
    vi.stubGlobal("fetch", fakeServer({ "/api/setup/password": () => reply(409, taken) }));
    renderAccess();

    await enterPassword("correct horse battery", "correct horse battery");
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
    expect(screen.queryByLabelText("Confirm password")).toBeNull();
    expect(getToken()).toBeNull();
  });

  it("offers the regular sign-in where this page cannot set the password", async () => {
    vi.stubGlobal("fetch", fakeServer({ "/api/setup": () => reply(200, { needed: true, password: false, link: false }) }));
    renderAccess();

    await openOtherWays();
    fireEvent.click(await screen.findByRole("button", { name: "Use a server password instead" }));
    expect(screen.getByText(/This page cannot set the server password/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Server password")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Link to your toodo.dev account" })).toBeInTheDocument();

    await openOtherWays();
    fireEvent.click(screen.getByRole("button", { name: "Use a server password instead" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign in another way" }));
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
  });

  it("opens the toodo.dev sign-in the server starts to link this server", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const server = fakeServer();
    vi.stubGlobal("fetch", server);
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Link to your toodo.dev account" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(signInUrl));
    expect(requests(server, "/api/setup/link").map((init) => init?.method)).toEqual(["POST"]);
  });

  it("opens toodo.dev's sign-in where the server cannot start linking", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });

    const notHere = fakeServer({ "/api/setup": () => reply(200, { ...fresh, link: false }) });
    vi.stubGlobal("fetch", notHere);
    renderAccess();
    fireEvent.click(await screen.findByRole("button", { name: "Link to your toodo.dev account" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(accountSignIn));
    expect(requests(notHere, "/api/setup/link")).toEqual([]);
    cleanup();

    assign.mockClear();
    const withoutRemoteAccess = { code: "notFound", kind: "notFound", message: "this server runs without remote access; set a password instead" };
    vi.stubGlobal("fetch", fakeServer({ "/api/setup/link": () => reply(404, withoutRemoteAccess) }));
    renderAccess();
    fireEvent.click(await screen.findByRole("button", { name: "Link to your toodo.dev account" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(accountSignIn));
  });

  it("says why linking did not start", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const failed = { code: "external", kind: "external", message: "toodo.dev did not answer" };
    vi.stubGlobal("fetch", fakeServer({ "/api/setup/link": () => reply(502, failed) }));
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Link to your toodo.dev account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not start linking to your toodo.dev account: toodo.dev did not answer");
    expect(screen.getByRole("button", { name: "Link to your toodo.dev account" })).toBeEnabled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("shows the sign-in screen on a server that is set up or cannot say", async () => {
    const answers = [
      () => reply(200, { needed: false, password: true, link: true }),
      () => reply(404, "not found"),
      () => {
        throw new TypeError("Failed to fetch");
      },
    ];
    for (const answer of answers) {
      vi.stubGlobal("fetch", fakeServer({ "/api/setup": answer }));
      renderAccess();

      expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
      expect(screen.queryByRole("table")).toBeNull();
      cleanup();
    }
  });

  it("never offers the setup through the relay", async () => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    const server = fakeServer();
    vi.stubGlobal("fetch", server);
    renderAccess();

    expect(await screen.findByRole("link", { name: "Sign in with your toodo.dev account" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(requests(server, "/api/setup")).toEqual([]);
  });
});
