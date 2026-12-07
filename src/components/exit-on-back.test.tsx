import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ExitOnBack } from "@/components/exit-on-back";
import { platform } from "@/platform";

const shell = vi.hoisted(() => ({ pressBack: null as ((canGoBack: boolean) => void) | null }));

vi.mock("@/platform", () => ({
  platform: {
    onBackButton: vi.fn((cb: (canGoBack: boolean) => void) => {
      shell.pressBack = cb;
      return () => {
        shell.pressBack = null;
      };
    }),
    exitApp: vi.fn(async () => {}),
  },
}));

function pressBack(canGoBack: boolean) {
  act(() => shell.pressBack!(canGoBack));
}

describe("ExitOnBack", () => {
  beforeAll(() => {
    // jsdom has no modal dialogs; Astryx opens its <dialog> with showModal.
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(platform.exitApp).mockClear();
  });

  it("asks before leaving the app on its first page and closes the app once confirmed", async () => {
    render(<ExitOnBack />);
    pressBack(false);
    fireEvent.click(await screen.findByRole("button", { name: "Exit" }));
    expect(screen.getByText("Exit Toodo?")).toBeInTheDocument();
    expect(platform.exitApp).toHaveBeenCalledOnce();
  });

  it("goes back a history entry while there is one, without asking", () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    render(<ExitOnBack />);
    pressBack(true);
    expect(back).toHaveBeenCalledOnce();
    expect(screen.queryByText("Exit Toodo?")).not.toBeInTheDocument();
    expect(platform.exitApp).not.toHaveBeenCalled();
  });

  it("closes the open question on back even when the web view cannot go back", async () => {
    render(<ExitOnBack />);
    pressBack(false);
    expect(await screen.findByText("Exit Toodo?")).toBeInTheDocument();
    pressBack(false);
    expect(screen.queryByText("Exit Toodo?")).not.toBeInTheDocument();
    expect(platform.exitApp).not.toHaveBeenCalled();
  });
});
