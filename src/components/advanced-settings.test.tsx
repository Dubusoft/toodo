// First, so its mocks of the bindings are in place before the panel imports them.
import { setUpApp } from "@/test/app";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AdvancedSettings, DifferentServer } from "@/components/advanced-settings";
import { useDoriConnected } from "@/components/dori-config-panel";
import { I18nProvider } from "@/lib/i18n";
import { forgetRelayHost } from "@/web/server";

const relay = vi.hoisted(() => ({ host: null as string | null }));

vi.mock("@/web/server", async (original) => ({
  ...(await original<typeof import("@/web/server")>()),
  forgetRelayHost: vi.fn(),
  get relayHost() {
    return relay.host;
  },
}));

// Dori's config is not read here: whether the server has Dori is what each test says.
vi.mock("@/components/dori-config-panel", async (original) => ({
  ...(await original<typeof import("@/components/dori-config-panel")>()),
  useDoriConfig: () => ({ data: undefined }),
  useDoriConnected: vi.fn(),
}));

function renderAdvanced() {
  render(
    <I18nProvider>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AdvancedSettings />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe("AdvancedSettings", () => {
  setUpApp();
  beforeEach(() => {
    relay.host = null;
  });

  it("says how to turn Dori on, folded into one line, on a server without Dori", () => {
    vi.mocked(useDoriConnected).mockReturnValue(false);
    renderAdvanced();

    const summary = screen.getByText("Turn on Dori");
    const details = summary.closest("details")!;
    expect(summary.tagName).toBe("SUMMARY");
    expect(details).not.toHaveAttribute("open");
    expect(within(details).getByText("toodo init")).toBeInTheDocument();
    // git is what each computer needs; GitHub is reached through the App installed under Account & devices, not gh.
    const prerequisites = within(details).getByText("dori doctor").closest("p");
    expect(prerequisites).toHaveTextContent(/\bgit\b/);
    expect(prerequisites).toHaveTextContent("Settings > Account & devices");
    expect(within(details).queryAllByText(/\bgh\b|GitHub CLI/)).toEqual([]);
    expect(within(details).queryAllByRole("link")).toEqual([]);
  });

  it("shows no way to turn Dori on while whether the server has Dori is unknown", () => {
    vi.mocked(useDoriConnected).mockReturnValue(null);
    renderAdvanced();
    expect(screen.queryByText("Turn on Dori")).toBeNull();
  });

  it("shows no way to turn Dori on once Dori is there, and leaves Dori's details to its own section", () => {
    vi.mocked(useDoriConnected).mockReturnValue(true);
    renderAdvanced();
    expect(screen.queryByText("Turn on Dori")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Dori status in full" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Dori config file" })).toBeNull();
  });
});

function renderBlock() {
  render(
    <I18nProvider>
      <DifferentServer />
    </I18nProvider>,
  );
}

describe("DifferentServer", () => {
  setUpApp();
  beforeEach(() => {
    relay.host = "abcdefghijklmnopqrstuvwxya";
    vi.mocked(forgetRelayHost).mockReset();
  });

  it("shows nothing for an app that opens its server directly", () => {
    relay.host = null;
    renderBlock();

    expect(screen.queryByRole("button", { name: "Use a different server" })).toBeNull();
  });

  it("forgets the relay host and reloads only after a confirmation", () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    renderBlock();

    fireEvent.click(screen.getByRole("button", { name: "Use a different server" }));
    expect(forgetRelayHost).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Use a different server?" })).getByRole("button", { name: "Forget this server" }));

    expect(forgetRelayHost).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("keeps the server when the confirmation is cancelled", () => {
    renderBlock();

    fireEvent.click(screen.getByRole("button", { name: "Use a different server" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));

    expect(forgetRelayHost).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
