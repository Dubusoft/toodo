import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PlaceHeader } from "@/components/chat/place-header";
import { channel, thread } from "@/components/chat/test-fixtures";
import type { ChatThread } from "@/lib/bindings";

vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queries")>()),
  useUpdateChatChannel: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null }),
  useUpdateChatThread: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));

const noop = () => {};

/** The header of `shown` in a chat as wide as `width` pixels; the header's layout follows its container. */
function header(shown: ChatThread, width: number) {
  return render(
    <div className="@container" style={{ width }}>
      <PlaceHeader
        channel={channel(1, "general")}
        thread={shown}
        threadLabel={shown.title}
        waiting={[]}
        onBack={noop}
        onSearch={noop}
        onClose={noop}
        onOpenWaiting={noop}
        onShowTask={noop}
      />
    </div>,
  );
}

describe("PlaceHeader", () => {
  const long = "Working on the review fixes for the login flow and its tests, ".repeat(4).trim();

  for (const width of [360, 1200]) {
    it(`shows the thread's status line under its title on one cut line, whole on hover, at ${width}px`, () => {
      const { unmount } = header(thread(5, "Ship login", { statusLine: long, statusLineAt: 1700000000 }), width);
      const title = screen.getByRole("heading", { name: /Ship login/ });
      const line = screen.getByTitle(long);
      expect(line.textContent).toBe(`Current status: ${long}`);
      expect(line.className).toContain("truncate");
      expect(line.className).toContain("text-muted-foreground");
      // It follows the title, in the same block.
      expect(title.nextElementSibling).toBe(line);
      unmount();
    });
  }

  it("shows no status line while the thread has none, or the server sends none", () => {
    const { unmount } = header(thread(5, "Ship login"), 360);
    expect(screen.queryByText(/Current status/)).toBeNull();
    unmount();
    const { statusLine: _line, statusLineAt: _at, ...older } = thread(6, "Docs");
    header(older, 1200);
    expect(screen.queryByText(/Current status/)).toBeNull();
  });
});
