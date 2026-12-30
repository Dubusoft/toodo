import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServerUpdate } from "@/components/server-update";
import { VersionSettings } from "@/components/settings-dialog";
import type { ServerUpdateStatus, UpdateCheck } from "@/lib/bindings";
import { I18nProvider } from "@/lib/i18n";
import { appInfoKey, updateCheckKey } from "@/lib/queries/keys";
import { checkForNewBuild } from "@/web/build";

// The server's version and its update check, which the Server version row shows.
vi.mock("@/lib/bindings", async (original) => {
  const actual = await original<typeof import("@/lib/bindings")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      getAppLanguage: async () => null,
      appInfo: async () => ({ name: "toodo", version: "2.0.0" }),
      checkUpdate: async () => ({ current: "2.0.0", channel: "latest", latest: "2.1.0", newer: true, error: null }),
    },
  };
});

const TOKEN_KEY = "toodo-server-token";

const idle: ServerUpdateStatus = { supported: true, state: "idle", trigger: null, startedAt: null, endedAt: null, exitCode: null, log: "" };
const running = (log: string): ServerUpdateStatus => ({ ...idle, state: "running", trigger: "manual", startedAt: 1, log });
const check = (over: Partial<UpdateCheck>): UpdateCheck => ({ current: "2.0.0", channel: "latest", latest: "2.0.0", newer: false, error: null, ...over });
const ended = (exitCode: number, log: string): ServerUpdateStatus => ({
  ...idle, state: exitCode === 0 ? "succeeded" : "failed", trigger: "manual", startedAt: 1, endedAt: 2, exitCode, log,
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  document.head.innerHTML = "";
});

/**
 * The server: answers a read of its update with `server.update`, or with a 503 while that is "unavailable", as while
 * its supervisor restarts; a start is counted and answered with `started`, which later reads answer too. Its
 * `/version.json` names the build it serves.
 */
function serve(update: ServerUpdateStatus | "unavailable", started = running("$ dori update\n")) {
  localStorage.setItem(TOKEN_KEY, "secret");
  const server = { update, reads: 0, starts: 0 };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/version.json") return Response.json({ build: "9f8e7d6c5b4a3921" });
    if (path !== "/api/server-update") return new Response("Not Found", { status: 404 });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    if (init?.method === "POST") {
      server.starts += 1;
      server.update = started;
      return Response.json({ ok: true, update: started }, { status: 202 });
    }
    server.reads += 1;
    return server.update === "unavailable"
      ? Response.json({ ok: false, code: "unavailable" }, { status: 503 })
      : Response.json({ ok: true, update: server.update });
  }));
  return server;
}

function renderShown(ui: ReactNode) {
  localStorage.setItem("toodo-locale", "en");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider>
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
    </I18nProvider>,
  );
  return queryClient;
}

describe("ServerUpdate", () => {
  it("asks before it updates the server, and Back or Escape starts nothing", async () => {
    const server = serve(idle);
    renderShown(<ServerUpdate active check={undefined} />);

    fireEvent.click(await screen.findByRole("button", { name: "Update server" }));
    const confirm = screen.getByRole("alertdialog", { name: "Update server" });
    expect(within(confirm).getByText(/newest release of its channel/)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Update server" }));
    fireEvent.keyDown(screen.getByRole("alertdialog", { name: "Update server" }), { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(server.starts).toBe(0);
  });

  it("shows in the button's place that the update runs, that it reconnects while the server restarts, and that it is done", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const server = serve(idle);
    const queryClient = renderShown(<ServerUpdate active check={undefined} />);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    fireEvent.click(await screen.findByRole("button", { name: "Update server" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Update server" })).getByRole("button", { name: "Run" }));
    expect(await screen.findByText("Updating the server…")).toBeInTheDocument();
    expect(server.starts).toBe(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(/dori update/)).toBeNull();

    // The server restarts into the new version, and its supervisor does not answer for a while.
    server.update = "unavailable";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await screen.findByText("Reconnecting to the server…")).toBeInTheDocument();
    expect(screen.queryByText("Updating the server…")).toBeNull();

    // While it does not answer, it is asked every 3 seconds rather than every second.
    const reads = server.reads;
    server.update = ended(0, "$ dori update\nInstalling 2.1.0\nUpdated to 2.1.0\n");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.reads).toBe(reads);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await screen.findByText("The server is updated.")).toBeInTheDocument();
    expect(screen.queryByText("Reconnecting to the server…")).not.toBeInTheDocument();
    expect(screen.queryByText(/Installing 2\.1\.0/)).toBeNull();
    expect(screen.getByRole("button", { name: "Update server" })).not.toHaveAttribute("aria-disabled", "true");
    // The server now runs another version, so its version and update check are read again.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: appInfoKey });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: updateCheckKey });
  });

  it("says nothing was installed when a succeeded update log says it was up to date", async () => {
    serve(ended(0, "$ dori update\nUP_TO_DATE npm @dubusoft/toodo@2.0.1-dev.747\n"));
    renderShown(<ServerUpdate active check={undefined} />);

    expect(await screen.findByText("The server already runs the newest version; nothing was installed.")).toBeInTheDocument();
    expect(screen.queryByText("The server is updated.")).not.toBeInTheDocument();
  });

  it("says no more that the server is updated once a newer version is out", async () => {
    serve(ended(0, "Updated to 2.0.0\n"));
    renderShown(<ServerUpdate active check={check({ latest: "2.1.0", newer: true })} />);

    expect(await screen.findByRole("button", { name: "Update server to v2.1.0" })).toBeInTheDocument();
    expect(screen.queryByText("The server is updated.")).not.toBeInTheDocument();
  });

  it.each([
    { case: "stopped", exitCode: 1, log: "$ dori update\nUPDATE_FAILED npm ci: network timeout\nWARN cleanup\n", line: "The server could not be updated: npm ci: network timeout" },
    { case: "ended without saying where", exitCode: 1, log: "npm ERR! network timeout\n", line: "The server could not be updated: npm ERR! network timeout" },
    {
      case: "installed the version but not all after it", exitCode: 2, log: "UPDATED 2.1.0\nUPDATE_SUMMARY changed: server; failed: runner air upgrade\ndone\n",
      line: "The new version is installed, but some work after the install failed: runner air upgrade",
    },
  ])("says in one line why an update that $case failed, and starts it again at once", async ({ exitCode, log, line }) => {
    const server = serve(ended(exitCode, log));
    renderShown(<ServerUpdate active check={undefined} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(line);
    expect(screen.getByRole("alert").textContent).toBe(line);
    expect(screen.queryByText(/exit code/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try the server update again" }));
    expect(await screen.findByText("Updating the server…")).toBeInTheDocument();
    expect(server.starts).toBe(1);
  });

  it("leaves out an old failure once the server is on the newest version", async () => {
    serve(ended(1, "UPDATE_FAILED npm ci: network timeout\n"));
    renderShown(<ServerUpdate active check={check({})} />);

    expect(await screen.findByRole("button", { name: "Update server" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    { name: "up to date", value: check({}), label: "Update server", disabled: true },
    { name: "newer", value: check({ latest: "2.1.0", newer: true }), label: "Update server to v2.1.0", disabled: false },
    { name: "failed", value: check({ latest: null, error: "unreachable" }), label: "Update server", disabled: false },
    { name: "unknown", value: undefined, label: "Update server", disabled: false },
  ])("sets the update button for a check that is $name", async ({ value, label, disabled }) => {
    serve(idle);
    renderShown(<ServerUpdate active check={value} />);

    const button = await screen.findByRole("button", { name: label });
    if (disabled) expect(button).toHaveAttribute("aria-disabled", "true");
    else expect(button).not.toHaveAttribute("aria-disabled", "true");
  });

  it("shows how to update a server that cannot update itself from the app, with the command to copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const server = serve({ ...idle, supported: false });
    const queryClient = renderShown(<ServerUpdate active check={undefined} />);
    await vi.waitFor(() => {
      expect(server.reads).toBeGreaterThan(0);
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(screen.queryByRole("button", { name: "Update server" })).not.toBeInTheDocument();
    expect(screen.getByText("Update the server on the computer it runs on. This page offers to reload once it is updated.")).toBeInTheDocument();
    const command = screen.getByText("Show command").closest("details")!;
    expect(command).not.toHaveAttribute("open");
    expect(within(command).getByText("toodo update")).toBeInTheDocument();
    fireEvent.click(within(command).getByRole("button", { name: "Copy" }));
    expect(await within(command).findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("toodo update");
  });
});

describe("VersionSettings", () => {
  it("shows the app's version apart from the server's, each with its own newer version and update", async () => {
    document.head.innerHTML = '<meta name="toodo-build" content="0a1b2c3d4e5f6a7b">';
    serve(idle);
    await checkForNewBuild();
    renderShown(<VersionSettings active />);

    const app = screen.getByRole("group", { name: "App version" });
    expect(within(app).getByText("Build 0a1b2c3d4e5f6a7b")).toBeInTheDocument();
    expect(within(app).getByText("A new version of the app is available")).toBeInTheDocument();
    expect(within(app).getByRole("button", { name: "Update app" })).toBeInTheDocument();
    const server = screen.getByRole("group", { name: "Server version" });
    expect(await within(server).findByText("v2.0.0")).toBeInTheDocument();
    expect(await within(server).findByText("Toodo v2.1.0 is available (latest channel)")).toBeInTheDocument();
    expect(await within(server).findByRole("button", { name: "Update server to v2.1.0" })).toBeInTheDocument();
    // Each row keeps to its own version and update.
    expect(within(app).queryByText("v2.0.0")).not.toBeInTheDocument();
    expect(within(app).queryByRole("button", { name: /^Update server/ })).not.toBeInTheDocument();
    expect(within(server).queryByText(/^Build /)).not.toBeInTheDocument();
    expect(within(server).queryByRole("button", { name: "Update app" })).not.toBeInTheDocument();
  });
});
