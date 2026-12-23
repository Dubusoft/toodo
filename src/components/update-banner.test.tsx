import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

function renderBanner() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <UpdateBanner />
    </QueryClientProvider>,
  );
}

describe("UpdateBanner", () => {
  beforeEach(() => {
    runtime.kind = "capacitor";
    runtime.appUpdate = undefined;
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
});
