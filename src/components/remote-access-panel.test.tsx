import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { RemoteAccessPanel } from "@/components/remote-access-panel";
import type { RemoteAccessView } from "@/lib/remote-access";

const service = "https://toodo.dev";
const connecting: RemoteAccessView = {
  state: "connecting", userCode: "WDJB-MJHT", verificationUrl: `${service}/connect?code=WDJB-MJHT`, expiresAt: 4_102_444_800, service,
};
const online: RemoteAccessView = { state: "online", handle: "home", url: "https://home.toodo.dev", service };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("RemoteAccessPanel", () => {
  it("shows the online address once the machine is approved, even while the approval page's tab is in front", async () => {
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

    expect(await screen.findByRole("link", { name: "https://home.toodo.dev" })).toBeInTheDocument();
    expect(screen.queryByText("WDJB-MJHT")).not.toBeInTheDocument();
  });

  it("links a machine the relay alone reaches to the app built for the relay at its host id", async () => {
    localStorage.setItem("toodo-server-token", "secret");
    localStorage.setItem("toodo-locale", "en");
    const relayed: RemoteAccessView = { state: "relay", handle: "home", url: "https://home.toodo.dev", service, relayHost: "abcdefghijklmnopqrstuvwxya" };
    vi.stubGlobal("fetch", vi.fn(async (path: string) => (path === "/api/remote" ? Response.json(relayed) : new Response(null, { status: 404 }))));
    render(
      <I18nProvider>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <RemoteAccessPanel active />
        </QueryClientProvider>
      </I18nProvider>,
    );
    const link = await screen.findByRole("link", { name: "https://app.toodo.dev/#host=abcdefghijklmnopqrstuvwxya" });
    expect(link).toHaveAttribute("href", "https://app.toodo.dev/#host=abcdefghijklmnopqrstuvwxya");
  });
});
