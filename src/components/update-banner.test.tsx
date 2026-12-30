import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateBanner } from "@/components/update-banner";
import type { AppUpdate, PlatformKind } from "@/platform";

const runtime = vi.hoisted(() => ({
  kind: "capacitor" as PlatformKind,
  appUpdate: undefined as AppUpdate | undefined,
}));

vi.mock("@/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform")>()),
  platform: runtime,
}));

const status = { version: "2.0.0", latest: null, error: null };

function renderBanner(Banner = UpdateBanner) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Banner />
    </QueryClientProvider>,
  );
}

describe("UpdateBanner", () => {
  beforeEach(() => {
    runtime.kind = "capacitor";
    runtime.appUpdate = undefined;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("offers the mobile app's ready live update and restarts into it", async () => {
    const restart = vi.fn(async () => {});
    runtime.appUpdate = { status: async () => status, ready: async () => "2.1.0", restart };
    renderBanner();

    expect(await screen.findByText("Toodo 2.1.0 is ready")).toBeInTheDocument();
    expect(screen.getByText("Restart now to update, or it applies the next time you leave the app.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restart to update" }));
    await waitFor(() => expect(restart).toHaveBeenCalledOnce());
  });

  it("words the desktop app's offer around quitting Toodo", async () => {
    runtime.kind = "tauri";
    runtime.appUpdate = { status: async () => status, ready: async () => "2.1.0", restart: async () => {} };
    renderBanner();

    expect(await screen.findByText("Restart now to update, or it installs the next time you quit Toodo.")).toBeInTheDocument();
  });

  it("holds the offer back while the server is unreachable and offers it again once it answers", async () => {
    // Fresh modules: the server starts out reachable, and the banner follows what `serverFetch` finds.
    vi.resetModules();
    const { serverFetch } = await import("@/web/connection");
    const { UpdateBanner: Banner } = await import("@/components/update-banner");
    let up = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (!up) throw new TypeError("Failed to fetch");
        return new Response(null, { status: 401 });
      }),
    );
    runtime.appUpdate = { status: async () => status, ready: async () => "2.1.0", restart: async () => {} };
    renderBanner(Banner);
    const offer = await screen.findByText("Toodo 2.1.0 is ready");

    up = false;
    await act(async () => {
      await serverFetch("/api/rpc/list_tasks").catch(() => {});
    });
    await waitFor(() => expect(offer).not.toBeInTheDocument());

    up = true;
    await act(async () => {
      await serverFetch("/api/rpc/list_tasks");
    });
    expect(await screen.findByText("Toodo 2.1.0 is ready")).toBeInTheDocument();
  });
});
