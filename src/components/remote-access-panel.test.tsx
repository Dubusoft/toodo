import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { RemoteAccessPanel, RemoteAccessSwitch } from "@/components/remote-access-panel";
import type { RemoteAccessView } from "@/lib/remote-access";

const service = "https://toodo.dev";
const connecting: RemoteAccessView = {
  state: "connecting", userCode: "WDJB-MJHT", verificationUrl: `${service}/connect?code=WDJB-MJHT`, expiresAt: 4_102_444_800, service,
};
const relayHost = "abcdefghijklmnopqrstuvwxya";
const online: RemoteAccessView = { state: "online", handle: "home", service, relayHost };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("RemoteAccessPanel", () => {
  it("shows the app link once the machine is approved, even while the approval page's tab is in front", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    localStorage.setItem("toodo-server-token", "secret");
    localStorage.setItem("toodo-locale", "en");
    let view: RemoteAccessView = connecting;
    vi.stubGlobal("fetch", vi.fn(async (path: string) => (path === "/api/remote" ? Response.json(view) : new Response(null, { status: 404 }))));
    render(
      <I18nProvider>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <RemoteAccessPanel active />
        </QueryClientProvider>
      </I18nProvider>,
    );
    expect(await screen.findByText("WDJB-MJHT")).toBeInTheDocument();

    // The approval page opens in a new tab, which hides this one until the owner comes back to it.
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    view = online;
    await act(() => vi.advanceTimersByTimeAsync(2_000));

    expect(await screen.findByRole("link", { name: `https://app.toodo.dev/#host=${relayHost}` })).toBeInTheDocument();
    expect(screen.queryByText("WDJB-MJHT")).not.toBeInTheDocument();
  });

  it("links an online machine to the app built for the relay at its host id, with a QR code of that link", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    localStorage.setItem("toodo-locale", "en");
    vi.stubGlobal("fetch", vi.fn(async (path: string) => (path === "/api/remote" ? Response.json(online) : new Response(null, { status: 404 }))));
    render(
      <I18nProvider>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <RemoteAccessPanel active />
        </QueryClientProvider>
      </I18nProvider>,
    );
    const link = await screen.findByRole("link", { name: `https://app.toodo.dev/#host=${relayHost}` });
    expect(link).toHaveAttribute("href", `https://app.toodo.dev/#host=${relayHost}`);
    expect(screen.getAllByRole("img", { name: "QR code of this server's app link" })).toHaveLength(1);
    expect(screen.queryByText(/toodo\.dev\/?$/)).not.toBeInTheDocument();
  });

  it("keeps turning off out of the panel and in the switch of Settings > Advanced, which turns it back on once off", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    localStorage.setItem("toodo-locale", "en");
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path !== "/api/remote") return new Response(null, { status: 404 });
      if (init?.method !== "POST") return Response.json(online);
      posted.push(JSON.parse(String(init.body)));
      return Response.json({ state: "stopped", handle: "home", service });
    }));
    render(
      <I18nProvider>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <RemoteAccessPanel active />
          <RemoteAccessSwitch view={online} />
        </QueryClientProvider>
      </I18nProvider>,
    );
    const panel = await screen.findByRole("region", { name: "Remote access" });
    expect(within(panel).queryByRole("button", { name: "Turn off" })).not.toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Sign this machine out" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(await within(panel).findByRole("button", { name: "Turn on remote access" })).toBeInTheDocument();
    expect(posted).toEqual([{ op: "disconnect" }]);
  });

  it("links a host of the dev channel to the app on dev.toodo.dev", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    localStorage.setItem("toodo-locale", "en");
    const dev: RemoteAccessView = { ...online, relayApp: "https://dev.toodo.dev" };
    vi.stubGlobal("fetch", vi.fn(async (path: string) => (path === "/api/remote" ? Response.json(dev) : new Response(null, { status: 404 }))));
    render(
      <I18nProvider>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <RemoteAccessPanel active />
        </QueryClientProvider>
      </I18nProvider>,
    );
    const link = await screen.findByRole("link", { name: `https://dev.toodo.dev/#host=${relayHost}` });
    expect(link).toHaveAttribute("href", `https://dev.toodo.dev/#host=${relayHost}`);
  });
});
