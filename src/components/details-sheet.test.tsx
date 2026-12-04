import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DetailsSheet } from "@/components/details-sheet";

describe("DetailsSheet", () => {
  it("takes the focus when it opens and gives it back when it closes", () => {
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Show details</button>
          {open && (
            <DetailsSheet width="480px" onClose={() => setOpen(false)}>
              <li>Details</li>
            </DetailsSheet>
          )}
        </>
      );
    }
    render(<Page />);
    const opener = screen.getByRole("button", { name: "Show details" });
    opener.focus();

    fireEvent.click(opener);
    expect(screen.getByRole("heading", { name: "Task details" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Close details" }));
    expect(opener).toHaveFocus();
  });

  it("opens under the chat, comes to the front on a pointer press or a focus moved in, and leaves the chat on top once closed", () => {
    const root = document.documentElement;
    const { unmount } = render(
      <DetailsSheet width="480px" onClose={() => {}}>
        <li>Details</li>
      </DetailsSheet>,
    );
    const sheet = screen.getByRole("complementary");
    expect(screen.getByRole("heading", { name: "Task details" })).toHaveFocus();
    expect(root.dataset.frontPanel).toBeUndefined();

    fireEvent.pointerDown(screen.getByText("Details"));
    expect(root.dataset.frontPanel).toBe("details");

    delete root.dataset.frontPanel;
    screen.getByRole("button", { name: "Close details" }).focus();
    expect(sheet).toContainElement(document.activeElement as HTMLElement);
    expect(root.dataset.frontPanel).toBe("details");

    unmount();
    expect(root.dataset.frontPanel).toBeUndefined();
  });

  it("has no resize handle when full, as a lane alone fills the window", () => {
    const { rerender } = render(
      <DetailsSheet width="480px" onClose={() => {}}>
        <li>Details</li>
      </DetailsSheet>,
    );
    expect(screen.getByRole("separator")).toBeInTheDocument();

    rerender(
      <DetailsSheet width="480px" full onClose={() => {}}>
        <li>Details</li>
      </DetailsSheet>,
    );
    expect(screen.queryByRole("separator")).toBeNull();
  });
});
