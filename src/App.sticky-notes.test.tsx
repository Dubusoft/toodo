import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { StickyNote } from "@/lib/bindings";
import { goBack, mocked, renderApp, setUpApp } from "@/test/app";

// A server with Dori set up, which shows the sticky notes button beside the chat's.
vi.mock("@/web/dori-config", () => ({
  fetchDoriConfig: vi.fn(() => Promise.resolve({ path: "/home/a/.dori/config.json", present: true, error: null, entries: [] })),
  fetchDoriModels: vi.fn(),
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

  it("closes the sticky notes board with back on a phone without changing the route", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 47.99rem)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    renderApp();
    const pathname = window.location.pathname;
    fireEvent.click(await screen.findByRole("button", { name: /^Open sticky notes/ }));
    expect(await screen.findByRole("dialog", { name: "Sticky notes" })).toBeInTheDocument();

    await goBack();

    expect(screen.queryByRole("dialog", { name: "Sticky notes" })).not.toBeInTheDocument();
    expect(window.location.pathname).toBe(pathname);
    expect(screen.getByRole("main")).toBeInTheDocument();
  });

  it("lists a note Dori asks about under Needs attention and opens the board from it to answer", async () => {
    const asking: StickyNote = {
      id: 3,
      workspaceId: null,
      body: "Rename the **CLI**",
      status: "asking",
      threadId: null,
      question: "Rename it to `toodo`?",
      answer: null,
      answeredAt: null,
      taskIds: [],
      createdAt: 1,
      takenAt: 2,
      closedAt: null,
      closeNote: null,
      overdue: false,
      autopilot: true,
    };
    mocked.listWorkspaces.mockResolvedValue({ status: "ok", data: [] });
    mocked.listStickyNotes.mockImplementation((filter) => Promise.resolve({ status: "ok", data: filter.open ? [asking] : [] }));
    renderApp();

    const attention = await screen.findByRole("region", { name: /Needs attention/ });
    const questions = await within(attention).findByRole("list", { name: "Sticky notes Dori asks about" });
    expect(within(questions).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Note #3Rename the CLIAsking youRename it to toodo?",
    ]);
    expect(screen.queryByRole("dialog", { name: "Sticky notes" })).not.toBeInTheDocument();

    fireEvent.click(within(questions).getByRole("button", { name: /Rename the CLI/ }));
    const board = await screen.findByRole("dialog", { name: "Sticky notes" });
    expect(await within(board).findByRole("form", { name: "Answer the question about Note #3" })).toBeInTheDocument();
  });
});
