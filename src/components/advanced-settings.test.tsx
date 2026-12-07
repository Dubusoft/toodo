// First, so its mocks of the bindings are in place before the panel imports them.
import { setUpApp } from "@/test/app";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DifferentServer } from "@/components/advanced-settings";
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
