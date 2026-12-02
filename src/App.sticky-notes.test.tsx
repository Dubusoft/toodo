import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { mocked, renderApp, setUpApp } from "@/test/app";

// A server with Dori set up, which shows the sticky notes button beside the chat's.
vi.mock("@/web/dori-config", () => ({
  fetchDoriConfig: vi.fn(() => Promise.resolve({ path: "/home/a/.dori/config.json", present: true, error: null, entries: [] })),
  saveDoriConfig: vi.fn(),
}));

describe("App: sticky notes", () => {
  setUpApp();

  it("opens the sticky notes board and the chat one at a time", async () => {
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: /^Open chat/ }));
    expect(await screen.findByRole("dialog", { name: "Chat" })).toHaveAttribute("data-state", "open");

    fireEvent.click(await screen.findByRole("button", { name: /^Open sticky notes/ }));
    expect(await screen.findByRole("dialog", { name: "Sticky notes" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Chat" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Open chat/ }));
    expect(screen.getByRole("dialog", { name: "Chat" })).toHaveAttribute("data-state", "open");
    expect(screen.queryByRole("dialog", { name: "Sticky notes" })).not.toBeInTheDocument();
  });
});
