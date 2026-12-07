import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendNotification } from "@/web/notification";
import { pageShows } from "@/web/push";

vi.mock("@/web/push", () => ({ pageShows: vi.fn() }));

describe("sendNotification", () => {
  const shown = vi.fn();

  beforeEach(() => {
    shown.mockReset();
    vi.mocked(pageShows).mockReset();
    vi.stubGlobal(
      "Notification",
      class {
        constructor(title: string, options?: NotificationOptions) {
          shown(title, options);
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows an alert the page shows on this device", () => {
    vi.mocked(pageShows).mockReturnValue(true);

    sendNotification({ title: "Task paused", body: "#1 Add login", pushedAs: null });

    expect(shown).toHaveBeenCalledWith("Task paused", { body: "#1 Add login" });
    expect(pageShows).toHaveBeenCalledWith(null);
  });

  it("asks about an alert without a setting as one the server never pushes", () => {
    vi.mocked(pageShows).mockReturnValue(true);

    sendNotification({ title: "Task paused" });

    expect(pageShows).toHaveBeenCalledWith(null);
  });

  it("shows nothing the page does not show on this device", () => {
    vi.mocked(pageShows).mockReturnValue(false);

    sendNotification({ title: "Task started", body: "#1 Add login", pushedAs: "started" });

    expect(shown).not.toHaveBeenCalled();
    expect(pageShows).toHaveBeenCalledWith("started");
  });
});
