import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerAccess } from "@/components/server-access";
// Loaded up front: ServerAccess loads the wizard lazily, and these tests wait for the screen, not for a module transform.
import "@/components/setup-wizard";
import { guessDeviceLabel } from "@/web/devices";
import { getToken } from "@/web/session";

/** The host the app reaches through the relay, as `@/web/server` reads it. */
const relay = vi.hoisted(() => ({ host: null as string | null }));

vi.mock("@/web/server", async (original) => ({
  ...(await original<typeof import("@/web/server")>()),
  get relayHost() {
    return relay.host;
  },
}));

const deviceToken = "d".repeat(64);
const fresh = { needed: true, password: true, hosted: true };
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
      case "/api/setup/hosted":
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

async function enterPassword(password: string, confirm: string) {
  fireEvent.click(await screen.findByRole("button", { name: "Use self-hosted" }));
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

  it("compares self-hosted and hosted on a fresh server opened directly, before any sign-in starts", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server);
    renderAccess();

    const table = await screen.findByRole("table", { name: "Self-hosted vs Hosted" });
    expect(within(table).getAllByRole("columnheader").map((header) => header.textContent)).toEqual(["Self-hosted", "Hosted"]);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((row) => [within(row).getByRole("rowheader"), ...within(row).getAllByRole("cell")].map((cell) => cell.textContent))).toEqual([
      ["End-to-end encryption", "No", "Yes"],
      ["Machines on your local network", "Unlimited", "Unlimited"],
      ["Machines outside your network through the relay", "Not available", "Available"],
      ["Native apps for Windows, macOS, Linux, iOS, Android", "—", "Yes"],
    ]);
    expect(within(rows[3]).getByRole("img", { name: "No" })).toHaveTextContent("—");
    expect(screen.getByRole("button", { name: "Use self-hosted" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use hosted (toodo.dev)" })).toBeInTheDocument();
    expect(requests(server, "/api/sign-in")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Sign in another way" }));
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
  });

  it("sets the server password on the self-hosted path and signs this browser in with it", async () => {
    vi.stubGlobal("isSecureContext", false);
    const server = fakeServer();
    vi.stubGlobal("fetch", server);
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Use self-hosted" }));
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

  it("asks a browser on another device for the setup code and sends it with either setup", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const remote = { "/api/setup": () => reply(200, { ...fresh, code: true }) };
    const hostedServer = fakeServer(remote);
    vi.stubGlobal("fetch", hostedServer);
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Use hosted (toodo.dev)" }));
    expect(requests(hostedServer, "/api/setup/hosted")).toEqual([]);
    fireEvent.change(screen.getByLabelText("Setup code"), { target: { value: " 7k2m-9qxd-4trb " } });
    fireEvent.click(screen.getByRole("button", { name: "Use hosted (toodo.dev)" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(signInUrl));
    expect(requests(hostedServer, "/api/setup/hosted").map((init) => JSON.parse(String(init?.body)))).toEqual([{ setupCode: "7k2m-9qxd-4trb" }]);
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
    vi.stubGlobal("fetch", fakeServer({ "/api/setup": () => reply(200, { needed: true, password: false, hosted: false }) }));
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Use self-hosted" }));
    expect(screen.getByText(/This page cannot set the server password/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Server password")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("table", { name: "Self-hosted vs Hosted" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Use self-hosted" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign in another way" }));
    expect(await screen.findByText("macos approves 7K2M-9QXD-4TRB")).toBeInTheDocument();
  });

  it("opens the toodo.dev sign-in the server starts on the hosted path", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const server = fakeServer();
    vi.stubGlobal("fetch", server);
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Use hosted (toodo.dev)" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(signInUrl));
    expect(requests(server, "/api/setup/hosted").map((init) => init?.method)).toEqual(["POST"]);
  });

  it("opens toodo.dev's sign-in where the server cannot start the hosted setup", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });

    const notHere = fakeServer({ "/api/setup": () => reply(200, { ...fresh, hosted: false }) });
    vi.stubGlobal("fetch", notHere);
    renderAccess();
    fireEvent.click(await screen.findByRole("button", { name: "Use hosted (toodo.dev)" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(accountSignIn));
    expect(requests(notHere, "/api/setup/hosted")).toEqual([]);
    cleanup();

    assign.mockClear();
    const withoutRemoteAccess = { code: "notFound", kind: "notFound", message: "this server runs without remote access; set a password instead" };
    vi.stubGlobal("fetch", fakeServer({ "/api/setup/hosted": () => reply(404, withoutRemoteAccess) }));
    renderAccess();
    fireEvent.click(await screen.findByRole("button", { name: "Use hosted (toodo.dev)" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(accountSignIn));
  });

  it("says why the hosted setup did not start", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const failed = { code: "external", kind: "external", message: "toodo.dev did not answer" };
    vi.stubGlobal("fetch", fakeServer({ "/api/setup/hosted": () => reply(502, failed) }));
    renderAccess();

    fireEvent.click(await screen.findByRole("button", { name: "Use hosted (toodo.dev)" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not start the hosted setup: toodo.dev did not answer");
    expect(screen.getByRole("button", { name: "Use hosted (toodo.dev)" })).toBeEnabled();
    expect(assign).not.toHaveBeenCalled();
  });

  it("shows the sign-in screen on a server that is set up or cannot say", async () => {
    const answers = [
      () => reply(200, { needed: false, password: true, hosted: true }),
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
