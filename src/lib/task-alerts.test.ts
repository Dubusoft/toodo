import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notify, taskStatusAlerts, type TaskAlert } from "@/lib/task-alerts";
import type { Task } from "@/lib/bindings";
import { knowPushState, pageShows } from "@/web/push";

vi.mock("@/web/push", () => ({ knowPushState: vi.fn(), pageShows: vi.fn() }));

describe("taskStatusAlerts", () => {
  const task = (id: number, title: string, status: Task["status"], extra: Partial<Task> = {}) =>
    ({ id, title, status, dependsOn: [], resolution: null, ...extra }) as unknown as Task;
  const login = task(1, "Add login", "planned");

  it("alerts once for each task whose status changed", () => {
    const logout = task(2, "Add logout", "in_review");
    expect(
      taskStatusAlerts(
        [login, logout, task(3, "Add search", "planned")],
        [{ ...login, status: "in_progress" }, { ...logout, status: "done", resolution: "merged" }, task(3, "Add search", "planned")],
      ),
    ).toEqual([
      { title: "Task started", body: "#1 Add login: Planned -> In progress", pushedAs: "started" },
      { title: "Task done", body: "#2 Add logout: Awaiting completion -> Done", pushedAs: "finished" },
    ]);
  });

  it("words the review, not adopted, and pause transitions", () => {
    const started = { ...login, status: "in_progress" } as Task;
    expect(taskStatusAlerts([started], [{ ...started, status: "in_review" }])).toEqual([
      { title: "Task awaiting completion", body: "#1 Add login: In progress -> Awaiting completion", pushedAs: "completion" },
    ]);
    expect(taskStatusAlerts([started], [{ ...started, status: "done", resolution: "not_adopted" }])).toEqual([
      { title: "Task concluded without merging", body: "#1 Add login: In progress -> Not adopted", pushedAs: "finished" },
    ]);
    expect(taskStatusAlerts([started], [{ ...started, status: "done", resolution: "completed" }])).toEqual([
      { title: "Task done", body: "#1 Add login: In progress -> Completed", pushedAs: "finished" },
    ]);
    expect(taskStatusAlerts([started], [login])).toEqual([
      { title: "Task paused", body: "#1 Add login: In progress -> Planned", pushedAs: null },
    ]);
  });

  it("stays quiet for unchanged, new, and removed tasks", () => {
    expect(taskStatusAlerts([login], [login])).toEqual([]);
    expect(taskStatusAlerts([], [login])).toEqual([]);
    expect(taskStatusAlerts([login], [])).toEqual([]);
  });
});

describe("notify", () => {
  const shown = vi.fn();
  const requestPermission = vi.fn(async (): Promise<NotificationPermission> => "granted");
  const paused: TaskAlert = { title: "Task paused", body: "#1 Add login: In progress -> Planned", pushedAs: null };
  const started: TaskAlert = { title: "Task started", body: "#1 Add login: Planned -> In progress", pushedAs: "started" };

  /** A browser whose notification permission stands at `permission`. */
  function stubNotification(permission: NotificationPermission) {
    vi.stubGlobal(
      "Notification",
      Object.assign(
        class {
          constructor(title: string, options?: NotificationOptions) {
            shown(title, options);
          }
        },
        { permission, requestPermission },
      ),
    );
  }

  beforeEach(() => {
    shown.mockReset();
    requestPermission.mockClear();
    vi.mocked(knowPushState).mockReset().mockResolvedValue();
    vi.mocked(pageShows).mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("neither asks for permission nor shows anything while notifications are off for this device", async () => {
    stubNotification("default");
    vi.mocked(pageShows).mockReturnValue(false);

    await notify([paused, started]);

    expect(knowPushState).toHaveBeenCalledOnce();
    expect(requestPermission).not.toHaveBeenCalled();
    expect(shown).not.toHaveBeenCalled();
  });

  it("learns the device's state before deciding", async () => {
    stubNotification("granted");
    vi.mocked(pageShows).mockReturnValue(true);

    await notify([paused]);

    expect(vi.mocked(knowPushState).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(pageShows).mock.invocationCallOrder[0]);
  });

  it("shows the alert the server does not push and leaves the pushed one to it", async () => {
    stubNotification("default");
    vi.mocked(pageShows).mockImplementation((kind) => kind === null);

    await notify([paused, started]);

    expect(requestPermission).toHaveBeenCalledOnce();
    expect(shown.mock.calls).toEqual([[paused.title, { body: paused.body }]]);
  });

  it("shows nothing when the permission is refused", async () => {
    stubNotification("default");
    requestPermission.mockResolvedValueOnce("denied");
    vi.mocked(pageShows).mockReturnValue(true);

    await notify([paused]);

    expect(shown).not.toHaveBeenCalled();
  });
});
