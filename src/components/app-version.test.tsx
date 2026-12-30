import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppVersion } from "@/components/app-version";
import type { AppUpdate } from "@/platform";

const runtime = vi.hoisted(() => ({ appUpdate: undefined as AppUpdate | undefined }));

vi.mock("@/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform")>()),
  platform: runtime,
}));

const status = { version: "2.0.0", latest: null, error: null };

function renderVersion() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AppVersion />
    </QueryClientProvider>,
  );
}

describe("AppVersion", () => {
  beforeEach(() => {
    runtime.appUpdate = undefined;
  });

  it("shows the running web bundle version in the store-updated mobile app", async () => {
    runtime.appUpdate = { status: async () => status };
    renderVersion();

    expect(await screen.findByText("v2.0.0")).toBeInTheDocument();
    expect(screen.getByText("Web bundle")).toBeInTheDocument();
    expect(screen.getByLabelText("Web bundle")).toHaveTextContent(`v${__TOODO_VERSION__}`);
  });

  it("offers to restart into a ready live update in the mobile app", async () => {
    const restart = vi.fn(async () => {});
    runtime.appUpdate = { status: async () => status, ready: async () => "2.1.0", restart };
    renderVersion();

    expect(await screen.findByText("Version v2.1.0 of the app is ready to install")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Restart to update" }));
    await waitFor(() => expect(restart).toHaveBeenCalledOnce());
  });

  it("shows no ready notice in the mobile app while no live update is ready", async () => {
    runtime.appUpdate = { status: async () => status, ready: async () => null, restart: async () => {} };
    renderVersion();

    expect(await screen.findByText("v2.0.0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restart to update" })).not.toBeInTheDocument();
  });

  it("does not show the web bundle version in the desktop app, whose bundle is its release", async () => {
    runtime.appUpdate = { status: async () => status, update: async () => {} };
    renderVersion();

    expect(await screen.findByText("v2.0.0")).toBeInTheDocument();
    expect(screen.queryByText("Web bundle")).not.toBeInTheDocument();
  });
});
